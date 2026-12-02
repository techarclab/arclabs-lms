import { randomUUID } from 'node:crypto';
import {
  ConflictException,
  ForbiddenException,
  HttpException,
  HttpStatus,
  Injectable,
  NotFoundException,
  UnprocessableEntityException,
} from '@nestjs/common';
import type {
  AttemptResult,
  AttemptSession,
  DeliveredQuestion,
  ExamLobby,
  ExamState,
  HeartbeatResult,
  MyExamItem,
  ProctorEventResult,
  QuestionOption,
  ReviewItem,
  RunCodeResponse,
  CodingConfig,
  NextSectionResult,
} from '@arc/types';
import {
  outputsMatch,
  type GeoPosition,
  type HeartbeatInput,
  type ProctorEventInput,
  type RunCodeInput,
  type SaveAnswerInput,
} from '@arc/validation';
import { ExpectedOutputs } from './expected-outputs';
import { checkGeofence, formatDistance, type Campus } from './geofence';
import { CodeRunner, RunnerUnavailableError } from './code-runner';
import type { Prisma, User } from '../generated/prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import { DEFAULT_INSTRUCTIONS } from './exams.service';
import {
  ExamEngine,
  examState,
  SAVE_GRACE_SEC,
  toGradable,
  type ExamRow,
} from './exam-engine.service';
import {
  breakdown,
  competitionRanks,
  percentileOf,
  round2,
  shuffle,
  attemptOrder,
  hasSections,
  sectionGroups,
  sectionScores,
  UNSECTIONED,
  isAnswered,
  type QuestionResult,
} from './grading';

/**
 * Events that count towards the violation limit: actually leaving the exam. Blocked attempts
 * (devtools/shortcut keys, copy, paste, right-click) and camera drops are logged only — the key
 * never took effect, and a stray F12 on a laptop shouldn't end a strict exam.
 */
const COUNTED = new Set([
  'OUTSIDE_CAMPUS',
  'FULLSCREEN_EXIT',
  'TAB_HIDDEN',
  'WINDOW_BLUR',
  'SESSION_TAKEOVER',
  // Signs of AI help
  'MULTIPLE_SCREENS',
  'AI_EXTENSION',
  // Camera AI (only reported after an on-screen warning, see proctor-ai.ts). A phone, or another
  // person staying in view ~8 s, counts. Face missing / looking away are saved with a photo for
  // faculty to review but never submit an exam on their own (too many innocent causes).
  'MULTIPLE_FACES',
  'PHONE_DETECTED',
]);
const CAMERA_EVENTS = new Set(['FACE_MISSING', 'MULTIPLE_FACES', 'LOOKING_AWAY', 'PHONE_DETECTED']);
/** At most this many evidence photos per attempt. */
const MAX_SNAPSHOTS = 30;
/** A blur and a tab-hide usually fire together; count at most one violation per this many ms. */
const VIOLATION_DEBOUNCE_MS = 2500;
/** Leaving the campus is reported at most once per this many ms (the heartbeat runs every 15 s). */
const LOCATION_EVENT_GAP_MS = 5 * 60_000;
/** A session seen this recently is considered "still open" when another device starts. */
const LIVE_SESSION_MS = 20_000;

type QuestionOrder = { questionId: string; optionOrder: string[] }[];

/**
 * What this student sees: an attempt set aside for a re-exam doesn't count, and an open re-exam
 * keeps the exam "LIVE" for them until its deadline (even after the exam has closed for others).
 */
export function studentWindow(
  exam: { status: string; startsAt: Date | null; endsAt: Date | null },
  attempts: { attemptNo: number; voidedAt: Date | null; reexamUntil: Date | null }[],
  now = new Date(),
): { state: ExamState; endsAt: Date | null; counted: number } {
  const counted = attempts.filter((a) => !a.voidedAt);
  const base = examState(exam, now);
  const lastVoid = attempts.filter((a) => a.voidedAt).sort((a, b) => b.attemptNo - a.attemptNo)[0];
  const pending =
    lastVoid?.reexamUntil &&
    lastVoid.reexamUntil > now &&
    !counted.some((a) => a.attemptNo > lastVoid.attemptNo);
  if (pending && (base === 'ENDED' || base === 'LIVE')) {
    const until = lastVoid.reexamUntil!;
    const endsAt = exam.endsAt && exam.endsAt > until ? exam.endsAt : until;
    return { state: 'LIVE', endsAt, counted: counted.length };
  }
  return { state: base, endsAt: exam.endsAt, counted: counted.length };
}

@Injectable()
export class AttemptsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly engine: ExamEngine,
    private readonly runner: CodeRunner,
    private readonly expected: ExpectedOutputs,
  ) {}

  /** Last "Run" per attempt — a light brake on hammering the code runner. */
  private readonly lastRun = new Map<string, number>();

  // ───────── Listing & lobby ─────────

  /**
   * The student's exams. `window` limits it to exams open around that time (the notification bell
   * only needs recent and upcoming ones).
   */
  async listMine(user: User, window?: { from: Date; to: Date }): Promise<MyExamItem[]> {
    await this.engine.finalizeExpired({ userId: user.id });
    const memberships = await this.prisma.organizationMember.findMany({
      where: { userId: user.id, status: 'ACTIVE', organization: { status: 'ACTIVE' } },
      select: { organizationId: true },
    });
    const exams = await this.prisma.quiz.findMany({
      where: {
        organizationId: { in: memberships.map((m) => m.organizationId) },
        status: 'PUBLISHED',
        courseId: null,
        ...(window
          ? {
              AND: [
                { OR: [{ endsAt: null }, { endsAt: { gte: window.from } }] },
                { OR: [{ startsAt: null }, { startsAt: { lte: window.to } }] },
              ],
            }
          : {}),
      },
      include: { audiences: true },
      orderBy: { startsAt: 'desc' },
    });
    const items: MyExamItem[] = [];
    for (const exam of exams) {
      if (await this.engine.isAssigned(exam, user.id)) items.push(await this.myItem(exam, user));
    }
    return items;
  }

  async lobby(user: User, examId: string): Promise<ExamLobby> {
    const exam = await this.assignedExam(user, examId);
    await this.engine.finalizeExpired({ userId: user.id, quizId: examId });
    return {
      ...(await this.myItem(exam, user)),
      instructions: exam.instructions,
      negativeMarking: exam.negativeMarking,
      passPct: exam.passPct,
      requireFullscreen: exam.requireFullscreen,
      blockCopyPaste: exam.blockCopyPaste,
      maxViolations: exam.maxViolations,
      requireCamera: exam.requireCamera,
      resultVisibility: exam.resultVisibility,
      serverNow: new Date().toISOString(),
      campus: await this.campusInfo(exam),
      ...(await this.lobbyExtras(exam.id)),
      sectionsInOrder: exam.sectionsInOrder,
      defaultInstructions:
        !exam.instructions ||
        exam.instructions.replace(/\s+/g, ' ').trim() ===
          DEFAULT_INSTRUCTIONS.replace(/\s+/g, ' ').trim(),
    };
  }

  /** What the start page explains: the exam's sections and how many coding questions it has. */
  private async lobbyExtras(quizId: string) {
    const rows = await this.prisma.quizQuestion.findMany({
      where: { quizId },
      orderBy: { position: 'asc' },
      select: { section: true, question: { select: { type: true } } },
    });
    return {
      sections: hasSections(rows) ? sectionGroups(rows).map((g) => g.name) : [],
      codingCount: rows.filter((r) => r.question.type === 'CODING').length,
    };
  }

  private async myItem(exam: ExamRow, user: User): Promise<MyExamItem> {
    const [org, qs, attempts] = await Promise.all([
      this.prisma.organization.findUnique({
        where: { id: exam.organizationId },
        select: { name: true },
      }),
      this.prisma.quizQuestion.findMany({
        where: { quizId: exam.id },
        select: { question: { select: { points: true } } },
      }),
      this.prisma.quizAttempt.findMany({
        where: { quizId: exam.id, userId: user.id },
        orderBy: { attemptNo: 'desc' },
      }),
    ]);
    const win = studentWindow(exam, attempts);
    const state = win.state;
    const graded = attempts.filter((a) => a.status !== 'IN_PROGRESS' && !a.voidedAt);
    const inProgress = attempts.find((a) => a.status === 'IN_PROGRESS') ?? null;
    const last = graded[0] ?? null;
    const maxAttempts = exam.maxAttempts ?? 1;
    const visible = this.scoreVisible(exam);
    return {
      id: exam.id,
      organizationId: exam.organizationId,
      organizationName: org?.name ?? '',
      title: exam.title,
      folder: exam.folder,
      state,
      startsAt: exam.startsAt?.toISOString() ?? null,
      endsAt: win.endsAt?.toISOString() ?? null,
      durationMinutes: exam.timeLimitMinutes,
      questionCount: qs.length,
      totalMarks: qs.reduce((s, q) => s + q.question.points, 0),
      attemptsUsed: graded.length,
      maxAttempts,
      inProgressAttemptId: inProgress?.id ?? null,
      lastAttempt: last
        ? {
            id: last.id,
            percentage: visible && last.percentage !== null ? Number(last.percentage) : null,
            score: visible && last.score !== null ? Number(last.score) : null,
            passed: visible ? last.passed : null,
            submittedAt: last.submittedAt?.toISOString() ?? null,
            resultVisible: visible,
          }
        : null,
      canStart: state === 'LIVE' && (Boolean(inProgress) || graded.length < maxAttempts),
    };
  }

  // ───────── Start / resume ─────────

  async start(
    user: User,
    examId: string,
    meta: { ip?: string; userAgent?: string; location?: GeoPosition },
  ): Promise<AttemptSession> {
    const exam = await this.assignedExam(user, examId);
    const mine = await this.prisma.quizAttempt.findMany({
      where: { quizId: examId, userId: user.id },
      select: { attemptNo: true, voidedAt: true, reexamUntil: true },
    });
    const win = studentWindow(exam, mine);
    const state = win.state;
    if (state === 'SCHEDULED')
      throw new ForbiddenException({
        code: 'EXAM_NOT_OPEN',
        message: 'This exam hasn’t opened yet',
      });
    if (state === 'ENDED')
      throw new ForbiddenException({ code: 'EXAM_CLOSED', message: 'This exam has closed' });
    await this.engine.finalizeExpired({ userId: user.id, quizId: examId });

    const now = new Date();
    const sessionId = randomUUID();
    const existing = await this.prisma.quizAttempt.findFirst({
      where: { quizId: examId, userId: user.id, status: 'IN_PROGRESS' },
    });
    // On-campus exams: starting (or coming back) only from within the campus radius.
    const where = await this.assertOnCampus(exam, meta.location, existing?.id);

    if (existing) {
      const takeover =
        existing.lastSeenAt && now.getTime() - existing.lastSeenAt.getTime() < LIVE_SESSION_MS;
      // Strict exams (leaving submits): coming back after leaving — closed tab, reload, crash —
      // counts as leaving, even if the "left" event never reached us.
      const counts = Boolean(takeover) || exam.maxViolations === 1;
      await this.prisma.quizAttempt.update({
        where: { id: existing.id },
        data: {
          sessionId,
          lastSeenAt: now,
          ipAddress: meta.ip,
          userAgent: meta.userAgent,
          ...(where && existing.startLat === null ? where : {}),
          ...(counts ? { violationCount: { increment: 1 } } : {}),
          events: {
            create: {
              type: takeover ? 'SESSION_TAKEOVER' : 'RESUMED',
              counted: counts,
              meta: { ip: meta.ip ?? '' },
            },
          },
        },
      });
      if (counts && exam.maxViolations > 0 && existing.violationCount + 1 >= exam.maxViolations) {
        await this.engine.finalize(existing.id, 'VIOLATIONS');
        throw new ConflictException({
          code: 'AUTO_SUBMITTED',
          message:
            exam.maxViolations === 1
              ? 'You left the exam, so it has been submitted'
              : 'Your exam was submitted automatically after repeated violations',
          details: { attemptId: existing.id },
        });
      }
      return this.session(exam, existing.id, sessionId, true);
    }

    const used = await this.prisma.quizAttempt.count({
      where: { quizId: examId, userId: user.id },
    });
    // Attempts set aside for a re-exam don't use up the limit.
    const counted = await this.prisma.quizAttempt.count({
      where: { quizId: examId, userId: user.id, voidedAt: null },
    });
    if (counted >= (exam.maxAttempts ?? 1)) {
      throw new ConflictException({
        code: 'NO_ATTEMPTS_LEFT',
        message: 'You have used all your attempts for this exam',
      });
    }

    const questions = await this.engine.gradableQuestions(examId);
    if (!questions.length)
      throw new ConflictException({ code: 'EXAM_EMPTY', message: 'This exam has no questions' });
    // Sections stay in order; questions are shuffled only within their section.
    const ordered = attemptOrder(questions, exam.shuffleQuestions, shuffle);
    const order: QuestionOrder = ordered.map((q) => {
      const ids = (q.options as unknown as QuestionOption[]).map((o) => o.id);
      const shuffleable =
        exam.shuffleOptions && (q.type === 'SINGLE_CHOICE' || q.type === 'MULTIPLE_CHOICE');
      return { questionId: q.id, optionOrder: shuffleable ? shuffle(ids) : ids };
    });
    const byDuration = new Date(now.getTime() + (exam.timeLimitMinutes ?? 60) * 60_000);
    const closesAt = win.endsAt;
    const deadlineAt = closesAt && closesAt < byDuration ? closesAt : byDuration;

    try {
      const attempt = await this.prisma.quizAttempt.create({
        data: {
          organizationId: exam.organizationId,
          quizId: examId,
          userId: user.id,
          attemptNo: used + 1,
          questionOrder: order as unknown as Prisma.InputJsonValue,
          deadlineAt,
          sessionId,
          lastSeenAt: now,
          ipAddress: meta.ip,
          userAgent: meta.userAgent,
          ...(where ?? {}),
        },
      });
      return this.session(exam, attempt.id, sessionId, false);
    } catch (e) {
      // Two tabs pressing Start at the same instant: the unique (quiz, user, attemptNo) wins once.
      if ((e as { code?: string }).code === 'P2002') return this.start(user, examId, meta);
      throw e;
    }
  }

  private async session(
    exam: ExamRow,
    attemptId: string,
    sessionId: string,
    resumed: boolean,
  ): Promise<AttemptSession> {
    const attempt = await this.prisma.quizAttempt.findUniqueOrThrow({ where: { id: attemptId } });
    const order = attempt.questionOrder as unknown as QuestionOrder;
    const qs = await this.prisma.question.findMany({
      where: { id: { in: order.map((o) => o.questionId) } },
    });
    // Sample outputs left blank by the author are filled from the reference solution first.
    for (const q of qs) {
      const c = q.coding as unknown as CodingConfig | null;
      if (q.type === 'CODING' && c && this.expected.needsFill(c))
        q.coding = (await this.expected.ensure(q.id, c)) as unknown as typeof q.coding;
    }
    const byId = new Map(qs.map((q) => [q.id, q]));
    const sectionOf = await this.sectionsOf(exam.id);
    const gate = exam.sectionsInOrder ? this.sectionGroups(order, sectionOf) : null;
    const questions: DeliveredQuestion[] = order.map(({ questionId, optionOrder }) => {
      const q = byId.get(questionId)!;
      const opts = new Map((q.options as unknown as QuestionOption[]).map((o) => [o.id, o]));
      return {
        id: q.id,
        type: q.type,
        prompt: q.prompt,
        options: optionOrder.map((id) => opts.get(id)!).filter(Boolean),
        points: q.points,
        negativeMarks: exam.negativeMarking ? Number(q.negativeMarks) : 0,
        section: sectionOf(questionId),
        ...(q.type === 'CODING' && q.coding
          ? {
              coding: (() => {
                // Only sample tests reach the browser; hidden tests and the solution never do.
                const c = q.coding as unknown as CodingConfig;
                return {
                  languages: c.languages,
                  starter: c.starter ?? {},
                  samples: c.testCases
                    .filter((t) => t.sample)
                    .map((t) => ({ input: t.input, output: t.output })),
                  hiddenCount: c.testCases.filter((t) => !t.sample).length,
                  timeLimitMs: c.timeLimitMs ?? 2000,
                  mode: c.mode ?? 'tests',
                  ...(c.mode === 'ai'
                    ? { rubric: (c.rubric ?? []).map((r) => ({ text: r.text, points: r.points })) }
                    : {}),
                };
              })(),
            }
          : {}),
      };
    });
    return {
      attemptId,
      sessionId,
      examId: exam.id,
      title: exam.title,
      deadlineAt: attempt.deadlineAt!.toISOString(),
      serverNow: new Date().toISOString(),
      questions,
      answers: (attempt.answers ?? {}) as Record<string, unknown>,
      violationCount: attempt.violationCount,
      maxViolations: exam.maxViolations,
      requireFullscreen: exam.requireFullscreen,
      blockCopyPaste: exam.blockCopyPaste,
      requireCamera: exam.requireCamera,
      requireOnCampus: Boolean(await this.campusOf(exam)),
      negativeMarking: exam.negativeMarking,
      sectionsInOrder: Boolean(gate),
      sectionIndex: gate ? Math.min(attempt.sectionIndex, gate.groups.length - 1) : 0,
      resumed,
    };
  }

  // ───────── During the attempt ─────────

  async saveAnswer(
    user: User,
    attemptId: string,
    sessionId: string | undefined,
    input: SaveAnswerInput,
  ) {
    const attempt = await this.liveAttempt(user, attemptId, sessionId);
    const order = attempt.questionOrder as unknown as QuestionOrder;
    const entry = order.find((o) => o.questionId === input.questionId);
    if (!entry)
      throw new UnprocessableEntityException({
        code: 'INVALID_QUESTION',
        message: 'Question is not part of this exam',
      });
    const quiz = await this.prisma.quiz.findUniqueOrThrow({
      where: { id: attempt.quizId },
      select: { sectionsInOrder: true },
    });
    if (quiz.sectionsInOrder) {
      const gate = this.sectionGroups(order, await this.sectionsOf(attempt.quizId));
      if (gate && gate.indexOf(input.questionId) !== attempt.sectionIndex)
        throw new ConflictException({
          code: 'SECTION_LOCKED',
          message: 'This question is in another section. Finish the current section first.',
        });
    }
    const q = await this.prisma.question.findUniqueOrThrow({
      where: { id: input.questionId },
      select: { type: true, coding: true },
    });
    const langs = (q.coding as { languages?: string[] } | null)?.languages ?? [];
    const answer = normalizeAnswer(q.type, input.answer, entry.optionOrder, langs);

    const now = new Date();
    const count =
      answer === null
        ? await this.prisma
            .$executeRaw`UPDATE "quiz_attempts" SET "answers" = "answers" - ${input.questionId}, "lastSeenAt" = ${now}
            WHERE "id" = ${attemptId}::uuid AND "status" = 'IN_PROGRESS' AND "sessionId" = ${sessionId} AND "sectionIndex" = ${attempt.sectionIndex}`
        : await this.prisma
            .$executeRaw`UPDATE "quiz_attempts" SET "answers" = jsonb_set("answers", ARRAY[${input.questionId}], ${JSON.stringify(answer)}::jsonb, true), "lastSeenAt" = ${now}
            WHERE "id" = ${attemptId}::uuid AND "status" = 'IN_PROGRESS' AND "sessionId" = ${sessionId} AND "sectionIndex" = ${attempt.sectionIndex}`;
    if (count !== 1)
      throw new ConflictException({
        code: 'ATTEMPT_CLOSED',
        message: 'This attempt is no longer active',
      });
    return {
      savedAt: now.toISOString(),
      serverNow: now.toISOString(),
      deadlineAt: attempt.deadlineAt!.toISOString(),
    };
  }

  /** Exams with sections in order: closes the current section and opens the next one. */
  async nextSection(
    user: User,
    attemptId: string,
    sessionId: string | undefined,
  ): Promise<NextSectionResult> {
    const attempt = await this.liveAttempt(user, attemptId, sessionId);
    const quiz = await this.prisma.quiz.findUniqueOrThrow({
      where: { id: attempt.quizId },
      select: { sectionsInOrder: true },
    });
    const order = attempt.questionOrder as unknown as QuestionOrder;
    const gate = quiz.sectionsInOrder
      ? this.sectionGroups(order, await this.sectionsOf(attempt.quizId))
      : null;
    if (!gate)
      throw new ConflictException({ code: 'NO_SECTIONS', message: 'This exam has no sections' });
    const cur = attempt.sectionIndex;
    if (cur >= gate.groups.length - 1)
      throw new ConflictException({
        code: 'LAST_SECTION',
        message: 'This is the last section. Submit the exam when you are done.',
      });
    const answers = (attempt.answers ?? {}) as Record<string, unknown>;
    const unanswered = gate.groups[cur]!.filter((id) => !isAnswered(answers[id])).length;
    if (unanswered)
      throw new ConflictException({
        code: 'SECTION_INCOMPLETE',
        message: `Answer all questions of this section first (${unanswered} left).`,
        details: { unanswered },
      });
    const moved = await this.prisma.quizAttempt.updateMany({
      where: { id: attemptId, status: 'IN_PROGRESS', sessionId, sectionIndex: cur },
      data: { sectionIndex: cur + 1, lastSeenAt: new Date() },
    });
    if (moved.count !== 1)
      throw new ConflictException({
        code: 'ATTEMPT_CLOSED',
        message: 'This attempt is no longer active',
      });
    return { sectionIndex: cur + 1 };
  }

  /**
   * Sections of an attempt in the student's order (null when the exam has no sections):
   * the question ids of each section and the section of a question.
   */
  private sectionGroups(
    order: QuestionOrder,
    sectionOf: (questionId: string) => string | null,
  ): { groups: string[][]; indexOf: (questionId: string) => number } | null {
    if (!order.some((o) => sectionOf(o.questionId))) return null;
    const groups: string[][] = [];
    const at = new Map<string, number>();
    let last: string | null | undefined;
    for (const { questionId } of order) {
      const name = sectionOf(questionId);
      if (!groups.length || name !== last) groups.push([]);
      groups[groups.length - 1]!.push(questionId);
      at.set(questionId, groups.length - 1);
      last = name;
    }
    return { groups, indexOf: (id) => at.get(id) ?? -1 };
  }

  /** Student "Run": sample tests (or custom input) only — hidden tests run at submission. */
  async runCode(
    user: User,
    attemptId: string,
    sessionId: string | undefined,
    input: RunCodeInput,
  ): Promise<RunCodeResponse> {
    const attempt = await this.liveAttempt(user, attemptId, sessionId);
    const order = attempt.questionOrder as unknown as QuestionOrder;
    if (!order.some((o) => o.questionId === input.questionId))
      throw new UnprocessableEntityException({
        code: 'INVALID_QUESTION',
        message: 'Question is not part of this exam',
      });
    const q = await this.prisma.question.findUniqueOrThrow({ where: { id: input.questionId } });
    let c = q.coding as unknown as CodingConfig | null;
    if (c && this.expected.needsFill(c)) c = await this.expected.ensure(q.id, c);
    if (q.type !== 'CODING' || !c)
      throw new UnprocessableEntityException({
        code: 'NOT_CODING',
        message: 'This is not a coding question',
      });
    if (!c.languages.includes(input.language))
      throw new UnprocessableEntityException({
        code: 'LANGUAGE_NOT_ALLOWED',
        message: 'That language isn’t allowed for this question',
      });
    const now = Date.now();
    if (now - (this.lastRun.get(attemptId) ?? 0) < 2000)
      throw new HttpException(
        { code: 'RUN_TOO_FAST', message: 'Please wait a moment before running again' },
        HttpStatus.TOO_MANY_REQUESTS,
      );
    this.lastRun.set(attemptId, now);
    const limit = c.timeLimitMs ?? 2000;
    try {
      // AI-marked questions have no test cases: "Run" checks that the code compiles.
      if (c.mode === 'ai' && input.stdin === undefined) {
        const r = await this.runner.compile(input.language, input.code);
        return {
          results: [
            {
              input: '',
              expected: null,
              output: '',
              passed: r.ok,
              status: r.ok ? 'OK' : 'COMPILE_ERROR',
              error: r.error,
              timeMs: null,
            },
          ],
        };
      }
      if (input.stdin !== undefined) {
        const r = await this.runner.run(input.language, input.code, input.stdin, limit);
        return {
          results: [
            {
              input: input.stdin,
              expected: null,
              output: r.stdout,
              passed: null,
              status: r.status,
              error: r.error,
              timeMs: r.timeMs,
            },
          ],
        };
      }
      const samples = c.testCases.filter((t) => t.sample);
      const runs = await this.runner.runMany(
        input.language,
        input.code,
        samples.map((t) => t.input),
        limit,
      );
      return {
        results: runs.map((r, i) => ({
          input: samples[i]!.input,
          expected: samples[i]!.output,
          output: r.stdout,
          passed:
            r.status === 'OK' && outputsMatch(r.stdout, samples[i]!.output, c.compare ?? 'exact'),
          status: r.status,
          error: r.error,
          timeMs: r.timeMs,
        })),
      };
    } catch (e) {
      if (e instanceof RunnerUnavailableError)
        throw new ConflictException({
          code: 'RUNNER_UNAVAILABLE',
          message:
            'Running code isn’t available right now. Your code is saved and will be graded after you submit.',
        });
      throw e;
    }
  }

  async heartbeat(
    user: User,
    attemptId: string,
    sessionId: string | undefined,
    input: HeartbeatInput = {},
  ): Promise<HeartbeatResult> {
    const attempt = await this.liveAttempt(user, attemptId, sessionId);
    const now = new Date();
    await this.prisma.quizAttempt.update({ where: { id: attemptId }, data: { lastSeenAt: now } });
    const result: HeartbeatResult = {
      serverNow: now.toISOString(),
      deadlineAt: attempt.deadlineAt!.toISOString(),
      violationCount: attempt.violationCount,
      outsideCampus: null,
      autoSubmitted: false,
    };
    const exam = await this.prisma.quiz.findUniqueOrThrow({
      where: { id: attempt.quizId },
      select: { organizationId: true, requireOnCampus: true },
    });
    const campus = await this.campusOf(exam);
    if (!campus) return result;
    const since = new Date(now.getTime() - LOCATION_EVENT_GAP_MS);
    const recently = (type: 'OUTSIDE_CAMPUS' | 'LOCATION_OFF') =>
      this.prisma.proctorEvent.findFirst({ where: { attemptId, type, occurredAt: { gt: since } } });

    if (input.location) {
      const v = checkGeofence(campus, input.location);
      // A rough fix far away is not proof of leaving; only a clear "outside" counts.
      if (!v.inside && v.reason === 'OFF_CAMPUS') {
        result.outsideCampus = { distanceM: v.distanceM, radiusM: campus.radiusM };
        if (!(await recently('OUTSIDE_CAMPUS'))) {
          const r = await this.recordEvent(user, attemptId, sessionId, {
            type: 'OUTSIDE_CAMPUS',
            meta: {
              distanceM: v.distanceM,
              accuracyM: Math.round(input.location.accuracy),
              lat: input.location.lat,
              lng: input.location.lng,
            },
          } as unknown as ProctorEventInput);
          result.violationCount = r.violationCount;
          result.autoSubmitted = r.autoSubmitted;
        }
      }
    } else if (input.locationError || input.location === null) {
      if (!(await recently('LOCATION_OFF')))
        await this.prisma.proctorEvent.create({
          data: {
            attemptId,
            type: 'LOCATION_OFF',
            counted: false,
            meta: { reason: input.locationError ?? 'UNAVAILABLE' },
          },
        });
    }
    return result;
  }

  // ───────── Geofence (on-campus exams) ─────────

  /** The campus to check against, or null when the exam isn't on-campus (or none is set). */
  private async campusOf(exam: {
    organizationId: string;
    requireOnCampus: boolean;
  }): Promise<(Campus & { address: string | null }) | null> {
    if (!exam.requireOnCampus) return null;
    const org = await this.prisma.organization.findUnique({
      where: { id: exam.organizationId },
      select: { campusLat: true, campusLng: true, campusRadiusM: true, campusAddress: true },
    });
    if (!org || org.campusLat === null || org.campusLng === null) return null;
    return {
      lat: org.campusLat,
      lng: org.campusLng,
      radiusM: org.campusRadiusM,
      address: org.campusAddress,
    };
  }

  private async campusInfo(exam: { organizationId: string; requireOnCampus: boolean }) {
    const c = await this.campusOf(exam);
    return c ? { radiusM: c.radiusM, address: c.address } : null;
  }

  /**
   * Refuses to start (or resume) an on-campus exam from outside the campus radius. Returns the
   * position to store on the attempt. A refused resume is logged on that attempt for faculty.
   */
  private async assertOnCampus(
    exam: { organizationId: string; requireOnCampus: boolean },
    location: GeoPosition | undefined,
    attemptId?: string,
  ) {
    const campus = await this.campusOf(exam);
    if (!campus) return null;
    if (!location)
      throw new ForbiddenException({
        code: 'LOCATION_REQUIRED',
        message:
          'This exam must be written on campus. Allow location access in your browser and try again.',
        details: { radiusM: campus.radiusM },
      });
    const v = checkGeofence(campus, location);
    if (!v.inside) {
      if (attemptId)
        await this.prisma.proctorEvent.create({
          data: {
            attemptId,
            type: 'OUTSIDE_CAMPUS',
            counted: false,
            meta: {
              distanceM: v.distanceM,
              accuracyM: Math.round(location.accuracy),
              lat: location.lat,
              lng: location.lng,
              refused: true,
            },
          },
        });
      throw new ForbiddenException(
        v.reason === 'LOCATION_IMPRECISE'
          ? {
              code: 'LOCATION_IMPRECISE',
              message: `Your location isn’t precise enough (±${formatDistance(location.accuracy)}). Turn on Wi-Fi and precise location — or open the exam on your phone — and try again.`,
              details: { distanceM: v.distanceM, radiusM: campus.radiusM },
            }
          : {
              code: 'OFF_CAMPUS',
              message: `This exam can only be written on campus. You are about ${formatDistance(v.distanceM)} from the college (allowed: within ${campus.radiusM} m).`,
              details: { distanceM: v.distanceM, radiusM: campus.radiusM },
            },
      );
    }
    return {
      startLat: location.lat,
      startLng: location.lng,
      startAccuracyM: Math.round(location.accuracy),
      startDistanceM: v.distanceM,
    };
  }

  async recordEvent(
    user: User,
    attemptId: string,
    sessionId: string | undefined,
    input: ProctorEventInput,
  ): Promise<ProctorEventResult> {
    const attempt = await this.liveAttempt(user, attemptId, sessionId);
    const exam = await this.prisma.quiz.findUniqueOrThrow({
      where: { id: attempt.quizId },
      select: { maxViolations: true },
    });
    let counted = COUNTED.has(input.type);
    if (counted) {
      const recent = await this.prisma.proctorEvent.findFirst({
        where: {
          attemptId,
          counted: true,
          occurredAt: { gt: new Date(Date.now() - VIOLATION_DEBOUNCE_MS) },
        },
      });
      if (recent) counted = false;
    }
    const updated = await this.prisma.quizAttempt.update({
      where: { id: attemptId },
      data: {
        ...(counted ? { violationCount: { increment: 1 } } : {}),
        lastSeenAt: new Date(),
        events: {
          create: { type: input.type, counted, meta: (input.meta ?? {}) as Prisma.InputJsonValue },
        },
      },
      select: { violationCount: true },
    });
    if (input.snapshot && CAMERA_EVENTS.has(input.type)) {
      const count = await this.prisma.proctorSnapshot.count({ where: { attemptId } });
      if (count < MAX_SNAPSHOTS)
        await this.prisma.proctorSnapshot.create({
          data: {
            attemptId,
            eventType: input.type,
            image: Buffer.from(input.snapshot.slice(input.snapshot.indexOf(',') + 1), 'base64'),
          },
        });
    }
    const limit = exam.maxViolations;
    let autoSubmitted = false;
    if (counted && limit > 0 && updated.violationCount >= limit) {
      autoSubmitted = await this.engine.finalize(attemptId, 'VIOLATIONS');
    }
    return {
      violationCount: updated.violationCount,
      remaining: limit > 0 ? Math.max(0, limit - updated.violationCount) : null,
      autoSubmitted,
    };
  }

  async submit(
    user: User,
    attemptId: string,
    sessionId: string | undefined,
  ): Promise<AttemptResult> {
    const attempt = await this.ownAttempt(user, attemptId);
    if (attempt.status === 'IN_PROGRESS') {
      if (attempt.sessionId !== sessionId) {
        throw new ConflictException({
          code: 'SESSION_REPLACED',
          message: 'This exam is open in another window',
        });
      }
      await this.engine.finalize(attemptId, 'MANUAL');
    }
    return this.result(user, attemptId);
  }

  // ───────── Results ─────────

  async result(user: User, attemptId: string): Promise<AttemptResult> {
    let attempt = await this.ownAttempt(user, attemptId);
    if (attempt.status === 'IN_PROGRESS') {
      await this.engine.finalizeExpired({ id: attemptId });
      attempt = await this.ownAttempt(user, attemptId);
      if (attempt.status === 'IN_PROGRESS') {
        throw new ConflictException({
          code: 'IN_PROGRESS',
          message: 'This attempt is still in progress',
        });
      }
    }
    const exam = await this.prisma.quiz.findUniqueOrThrow({
      where: { id: attempt.quizId },
      include: { organization: { select: { name: true } } },
    });
    const scoreVisible = this.scoreVisible(exam);
    const reviewVisible = this.reviewVisible(exam);
    const questions = await this.engine.gradableQuestions(exam.id);
    const gradable = questions.map(toGradable);
    const results = (attempt.results ?? {}) as unknown as Record<string, QuestionResult>;

    let rank: number | null = null;
    let candidates: number | null = null;
    let percentile: number | null = null;
    if (scoreVisible) {
      const best = await this.bestPercentages(exam.id);
      const ranks = competitionRanks([...best.entries()].map(([id, value]) => ({ id, value })));
      rank = ranks.get(user.id) ?? null;
      candidates = best.size;
      const mine = best.get(user.id);
      percentile = mine !== undefined ? percentileOf(mine, [...best.values()]) : null;
    }

    const order = attempt.questionOrder as unknown as QuestionOrder;
    const qById = new Map(questions.map((q) => [q.id, q]));
    const sections = hasSections(questions);
    const answers = (attempt.answers ?? {}) as Record<string, unknown>;
    const review: ReviewItem[] | null = reviewVisible
      ? order.map(({ questionId }) => {
          const q = qById.get(questionId)!;
          const r = results[questionId] ?? { answered: false, correct: false, marks: 0 };
          return {
            questionId,
            section: sections ? q.section || UNSECTIONED : null,
            type: q.type,
            prompt: q.prompt,
            options: q.options as unknown as QuestionOption[],
            yourAnswer: answers[questionId] ?? null,
            correctAnswer: q.type === 'CODING' ? null : q.correctAnswer,
            explanation: q.explanation,
            correct: r.correct,
            answered: r.answered,
            marks: r.marks,
            points: q.points,
            ...(q.type === 'CODING'
              ? {
                  testsPassed: r.testsPassed ?? 0,
                  testsTotal: r.testsTotal ?? 0,
                  pending: r.pending,
                  ai: r.ai,
                  override: r.override,
                }
              : {}),
          };
        })
      : null;

    const num = (d: unknown) => (d === null || d === undefined ? null : Number(d));
    return {
      attemptId,
      examId: exam.id,
      title: exam.title,
      organizationName: exam.organization.name,
      scoreVisible,
      releaseNote: !scoreVisible
        ? 'Your answers were submitted. Results will be published by your institution.'
        : !reviewVisible
          ? exam.resultVisibility === 'SCORE_NOW_ANSWERS_AFTER_CLOSE'
            ? 'Correct answers and explanations unlock when the exam window closes.'
            : 'Detailed answers will be available when results are released.'
          : null,
      score: scoreVisible ? num(attempt.score) : null,
      maxScore: scoreVisible ? num(attempt.maxScore) : null,
      percentage: scoreVisible ? num(attempt.percentage) : null,
      passed: scoreVisible ? attempt.passed : null,
      passPct: exam.passPct,
      correctCount: scoreVisible ? attempt.correctCount : null,
      wrongCount: scoreVisible ? attempt.wrongCount : null,
      unansweredCount: scoreVisible ? attempt.unansweredCount : null,
      timeTakenSec: attempt.timeTakenSec,
      submittedAt: attempt.submittedAt?.toISOString() ?? null,
      submitReason: attempt.submitReason,
      violationCount: attempt.violationCount,
      rank,
      candidates,
      percentile,
      byTopic: scoreVisible
        ? breakdown(gradable, results, (q) => q.topic ?? 'General').map(toRow)
        : [],
      byDifficulty: scoreVisible
        ? breakdown(gradable, results, (q) => q.difficulty).map(toRow)
        : [],
      bySection: scoreVisible ? sectionScores(questions, results) : [],
      review,
      reviewAvailableAt:
        !reviewVisible && exam.resultVisibility === 'SCORE_NOW_ANSWERS_AFTER_CLOSE'
          ? (exam.endsAt?.toISOString() ?? null)
          : null,
      codingPending: attempt.codingPending,
    };
  }

  /** Section of each question of an exam (null for all when the exam has no sections). */
  private async sectionsOf(quizId: string) {
    const rows = await this.prisma.quizQuestion.findMany({
      where: { quizId },
      select: { questionId: true, section: true },
    });
    const map = new Map(rows.map((r) => [r.questionId, r.section]));
    const any = hasSections(rows);
    return (questionId: string) => (any ? map.get(questionId) || UNSECTIONED : null);
  }

  /** Best graded percentage per candidate. */
  async bestPercentages(quizId: string) {
    const rows = await this.prisma.quizAttempt.groupBy({
      by: ['userId'],
      where: { quizId, status: 'GRADED', voidedAt: null },
      _max: { percentage: true },
    });
    return new Map(rows.map((r) => [r.userId, Number(r._max.percentage ?? 0)]));
  }

  private scoreVisible(exam: { resultVisibility: string; resultsReleasedAt: Date | null }) {
    return exam.resultVisibility !== 'MANUAL_RELEASE' || Boolean(exam.resultsReleasedAt);
  }

  private reviewVisible(exam: {
    resultVisibility: string;
    resultsReleasedAt: Date | null;
    endsAt: Date | null;
  }) {
    if (exam.resultsReleasedAt) return true;
    if (exam.resultVisibility === 'IMMEDIATE') return true;
    if (exam.resultVisibility === 'SCORE_NOW_ANSWERS_AFTER_CLOSE')
      return Boolean(exam.endsAt && new Date() >= exam.endsAt);
    return false;
  }

  // ───────── Guards ─────────

  private async assignedExam(user: User, examId: string) {
    const exam = await this.prisma.quiz.findFirst({
      where: { id: examId, status: 'PUBLISHED', courseId: null },
      include: { audiences: true },
    });
    if (!exam || !(await this.engine.isAssigned(exam, user.id))) throw new NotFoundException();
    return exam;
  }

  private async ownAttempt(user: User, attemptId: string) {
    const a = await this.prisma.quizAttempt.findFirst({
      where: { id: attemptId, userId: user.id },
    });
    if (!a) throw new NotFoundException();
    return a;
  }

  /** An attempt the caller may still write to: own, in progress, same session, before the deadline. */
  private async liveAttempt(user: User, attemptId: string, sessionId: string | undefined) {
    const a = await this.ownAttempt(user, attemptId);
    if (a.status !== 'IN_PROGRESS') {
      throw new ConflictException({
        code: 'ATTEMPT_CLOSED',
        message: 'This exam has already been submitted',
        details: { submitReason: a.submitReason },
      });
    }
    if (!sessionId || a.sessionId !== sessionId) {
      throw new ConflictException({
        code: 'SESSION_REPLACED',
        message:
          'This exam was opened in another window. Only the most recent window can continue.',
      });
    }
    if (a.deadlineAt && Date.now() > a.deadlineAt.getTime() + SAVE_GRACE_SEC * 1000) {
      await this.engine.finalizeExpired({ id: a.id });
      throw new ConflictException({
        code: 'TIME_UP',
        message: 'Time is up — your exam has been submitted',
      });
    }
    return a;
  }
}

function toRow(r: { key: string; correct: number; total: number; pct: number }) {
  return { key: r.key, correct: r.correct, total: r.total, pct: round2(r.pct) };
}

/** Validates an answer against the question type and the options actually shown. null = clear. */
function normalizeAnswer(
  type: string,
  answer: unknown,
  optionIds: string[],
  languages: string[] = [],
): unknown {
  if (answer === null || answer === '' || (Array.isArray(answer) && answer.length === 0))
    return null;
  const bad = () =>
    new UnprocessableEntityException({
      code: 'INVALID_ANSWER',
      message: 'Answer does not match the question type',
    });
  switch (type) {
    case 'SINGLE_CHOICE':
    case 'TRUE_FALSE':
      if (typeof answer !== 'string' || !optionIds.includes(answer)) throw bad();
      return answer;
    case 'MULTIPLE_CHOICE':
      if (
        !Array.isArray(answer) ||
        !answer.every((a) => typeof a === 'string' && optionIds.includes(a))
      )
        throw bad();
      return [...new Set(answer as string[])];
    case 'NUMERIC': {
      const n = typeof answer === 'number' ? answer : Number(answer);
      if (!Number.isFinite(n)) throw bad();
      return n;
    }
    case 'CODING': {
      const a = answer as { language?: unknown; code?: unknown };
      if (
        typeof a !== 'object' ||
        typeof a.code !== 'string' ||
        typeof a.language !== 'string' ||
        !languages.includes(a.language)
      )
        throw bad();
      return a.code.trim() ? { language: a.language, code: a.code } : null;
    }
    default:
      throw bad();
  }
}
