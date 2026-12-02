export type QuestionTypeName =
  'SINGLE_CHOICE' | 'MULTIPLE_CHOICE' | 'TRUE_FALSE' | 'NUMERIC' | 'CODING' | 'SHORT_ANSWER';
export type DifficultyName = 'EASY' | 'MEDIUM' | 'HARD';
export type ExamState = 'DRAFT' | 'SCHEDULED' | 'LIVE' | 'ENDED';
export type ResultVisibilityName = 'SCORE_NOW_ANSWERS_AFTER_CLOSE' | 'IMMEDIATE' | 'MANUAL_RELEASE';
export type SubmitReasonName = 'MANUAL' | 'TIME_UP' | 'VIOLATIONS' | 'WINDOW_CLOSED' | 'INSTRUCTOR';

export interface QuestionOption {
  id: string;
  text: string;
}

export type CodeLanguageName = 'c' | 'python' | 'arduino';

export interface CodingTestCase {
  id: string;
  input: string;
  output: string;
  sample: boolean;
}

/** Coding question setup (staff view — includes hidden tests and the reference solution). */
export interface CodingConfig {
  languages: CodeLanguageName[];
  starter: Partial<Record<CodeLanguageName, string>>;
  testCases: CodingTestCase[];
  timeLimitMs: number;
  solution?: { language: CodeLanguageName; code: string } | null;
  /** exact (default for old questions) or flexible: ignore spacing / case / blank lines, 31 = 31.00. */
  compare?: OutputCompare;
  /** tests (default): marks per test case passed · ai: AI marks the code against the rubric. */
  mode?: CodingMode;
  rubric?: RubricItem[];
  /** AI mode: % of the marks taken off when the code doesn't compile (default 25). */
  compilePenaltyPct?: number;
}

export type CodingMode = 'tests' | 'ai';

export interface RubricItem {
  text: string;
  points: number;
}

/** AI marking of one coding answer (stored with the attempt's results). */
export interface AiReview {
  compiled: boolean;
  compileError: string | null;
  criteria: { text: string; points: number; awarded: number; comment: string }[];
  /** Rubric total before / after the compile penalty. */
  awarded: number;
  max: number;
  penaltyPct: number;
  feedback: string;
  model: string;
}

export type OutputCompare = 'exact' | 'flexible';

/** What a student sees of a coding question: sample tests only. */
export interface DeliveredCoding {
  languages: CodeLanguageName[];
  starter: Partial<Record<CodeLanguageName, string>>;
  samples: { input: string; output: string }[];
  hiddenCount: number;
  timeLimitMs: number;
  mode?: CodingMode;
  /** AI mode: the marking scheme, shown to students. */
  rubric?: RubricItem[];
}

export type RunStatus =
  'OK' | 'COMPILE_ERROR' | 'RUNTIME_ERROR' | 'TIME_LIMIT' | 'MEMORY_LIMIT' | 'INTERNAL_ERROR';

export interface TestRunResult {
  input: string;
  expected: string | null; // null for custom input
  output: string;
  passed: boolean | null; // null for custom input
  status: RunStatus;
  error: string | null; // compiler / runtime message
  timeMs: number | null;
}

export interface RunCodeResponse {
  results: TestRunResult[];
}

/** Result of compiling code on the runner without running it. */
export interface CompileCheckResponse {
  ok: boolean;
  /** Compiler message when it doesn't compile. */
  error: string | null;
  timeMs: number;
}

export interface CodeRunnerStatus {
  configured: boolean;
  provider: 'arc' | 'judge0' | 'local' | null;
  languages: CodeLanguageName[];
  /** Whether the runner answered a health check just now (false while it is waking up). */
  ready?: boolean;
  /** Whether AI marking (for coding questions without test cases) is set up. */
  aiGrader?: boolean;
}

/** Staff view of a question (includes the answer key). */
export interface QuestionItem {
  id: string;
  type: QuestionTypeName;
  prompt: string;
  options: QuestionOption[];
  correctAnswer: unknown; // string[] option ids | {value, tolerance}
  explanation: string | null;
  points: number;
  negativeMarks: number;
  difficulty: DifficultyName;
  topic: string | null;
  folder: string | null;
  tags: string[];
  coding: CodingConfig | null;
  archived: boolean;
  usedInExams: number;
  locked: boolean; // used by a published exam → read-only
  createdAt: string;
  /** In an exam's question list: the section it belongs to (null = no sections). */
  section?: string | null;
}

/** GET /questions/folders */
export interface QuestionFolders {
  folders: { name: string; count: number }[];
  unfiled: number; // active questions in no folder
}

export interface ExamSettings {
  title: string;
  instructions: string | null;
  durationMinutes: number | null;
  startsAt: string | null;
  endsAt: string | null;
  passPct: number;
  maxAttempts: number;
  shuffleQuestions: boolean;
  shuffleOptions: boolean;
  negativeMarking: boolean;
  resultVisibility: ResultVisibilityName;
  requireFullscreen: boolean;
  blockCopyPaste: boolean;
  maxViolations: number;
  requireCamera: boolean;
  requireOnCampus: boolean;
  /** Exams with sections: one section at a time, no going back. */
  sectionsInOrder: boolean;
  /** Folder the exam belongs to, e.g. "Semester 2". */
  folder: string | null;
}

export interface ExamFolders {
  folders: { name: string; count: number }[];
  /** Exams in no folder. */
  unfiled: number;
}

export interface ExamSummary extends ExamSettings {
  id: string;
  state: ExamState;
  questionCount: number;
  totalMarks: number;
  assignedCount: number;
  submittedCount: number;
  inProgressCount: number;
  avgPct: number | null;
  publishedAt: string | null;
  resultsReleasedAt: string | null;
  createdAt: string;
}

export interface ExamDetail extends ExamSummary {
  questions: QuestionItem[];
  audience: {
    assignToAll: boolean;
    departments: { id: string; name: string }[];
    users: { id: string; fullName: string; email: string }[];
  };
  publishIssues: string[]; // empty = ready to publish
  editable: boolean; // questions/settings can change (draft)
}

// ───────── Student side ─────────

export interface MyExamItem {
  id: string;
  organizationId: string;
  organizationName: string;
  title: string;
  /** e.g. "Semester 2" */
  folder: string | null;
  state: ExamState;
  startsAt: string | null;
  endsAt: string | null;
  durationMinutes: number | null;
  questionCount: number;
  totalMarks: number;
  attemptsUsed: number;
  maxAttempts: number;
  inProgressAttemptId: string | null;
  lastAttempt: {
    id: string;
    percentage: number | null;
    score: number | null;
    passed: boolean | null;
    submittedAt: string | null;
    resultVisible: boolean;
  } | null;
  canStart: boolean;
}

export interface ExamLobby extends MyExamItem {
  instructions: string | null;
  negativeMarking: boolean;
  passPct: number;
  requireFullscreen: boolean;
  blockCopyPaste: boolean;
  maxViolations: number;
  requireCamera: boolean;
  resultVisibility: ResultVisibilityName;
  serverNow: string;
  /** Set when the exam must be written on campus. */
  campus: { radiusM: number; address: string | null } | null;
  /** Section names in order (empty when the exam has no sections). */
  sections?: string[];
  sectionsInOrder?: boolean;
  /** Number of coding questions. */
  codingCount?: number;
  /** True when `instructions` is still the built-in default text (nothing written by faculty). */
  defaultInstructions?: boolean;
}

/** A question as delivered to a student — no answer key. */
export interface DeliveredQuestion {
  id: string;
  type: QuestionTypeName;
  prompt: string;
  options: QuestionOption[];
  points: number;
  negativeMarks: number;
  coding?: DeliveredCoding;
  /** Exam section (e.g. "Aptitude"); null when the exam has no sections. */
  section?: string | null;
}

export interface AttemptSession {
  attemptId: string;
  sessionId: string;
  examId: string;
  title: string;
  deadlineAt: string;
  serverNow: string;
  questions: DeliveredQuestion[];
  answers: Record<string, unknown>;
  violationCount: number;
  maxViolations: number;
  requireFullscreen: boolean;
  blockCopyPaste: boolean;
  requireCamera: boolean;
  /** Location is checked during the exam (geofence). */
  requireOnCampus: boolean;
  /** Sections one at a time: the student is on section sectionIndex (0-based) and can't go back. */
  sectionsInOrder: boolean;
  sectionIndex: number;
  negativeMarking: boolean;
  resumed: boolean;
}

export interface NextSectionResult {
  sectionIndex: number;
}

export interface HeartbeatResult {
  serverNow: string;
  deadlineAt: string;
  violationCount: number;
  /** On-campus exams: set when the latest location is outside the campus radius. */
  outsideCampus: { distanceM: number; radiusM: number } | null;
  autoSubmitted: boolean;
}

/** The campus of a college, for on-campus exams. */
export interface CampusSettings {
  address: string | null;
  lat: number | null;
  lng: number | null;
  radiusM: number;
}

export interface GeocodeResult {
  label: string;
  lat: number;
  lng: number;
}

export interface ProctorEventResult {
  violationCount: number;
  remaining: number | null;
  autoSubmitted: boolean;
}

/** Marks in one section of an exam. */
export interface SectionScore {
  name: string;
  questions: number;
  marks: number;
  maxMarks: number;
  pct: number;
}

export interface BreakdownRow {
  key: string;
  correct: number;
  total: number;
  pct: number;
}

export interface ReviewItem {
  questionId: string;
  section?: string | null;
  type: QuestionTypeName;
  prompt: string;
  options: QuestionOption[];
  yourAnswer: unknown;
  correctAnswer: unknown;
  explanation: string | null;
  correct: boolean;
  answered: boolean;
  marks: number;
  points: number;
  /** Coding questions: hidden + sample test cases passed (details of hidden tests are never shown). */
  testsPassed?: number;
  testsTotal?: number;
  pending?: boolean; // waiting for the code runner
  /** AI-marked coding questions: rubric breakdown and feedback. */
  ai?: AiReview;
  /** Set when faculty changed the marks by hand. */
  override?: number;
}

export interface AttemptResult {
  attemptId: string;
  examId: string;
  title: string;
  organizationName: string;
  scoreVisible: boolean;
  releaseNote: string | null; // why something is hidden
  score: number | null;
  maxScore: number | null;
  percentage: number | null;
  passed: boolean | null;
  passPct: number;
  correctCount: number | null;
  wrongCount: number | null;
  unansweredCount: number | null;
  timeTakenSec: number | null;
  submittedAt: string | null;
  submitReason: SubmitReasonName | null;
  violationCount: number;
  rank: number | null;
  candidates: number | null;
  percentile: number | null;
  byTopic: BreakdownRow[];
  byDifficulty: BreakdownRow[];
  /** Marks per exam section, in exam order (empty when the exam has no sections). */
  bySection?: SectionScore[];
  review: ReviewItem[] | null;
  reviewAvailableAt: string | null;
  codingPending: boolean; // some coding answers are still waiting to be evaluated
}

// ───────── Staff analytics ─────────

export interface CandidateRow {
  userId: string;
  fullName: string;
  email: string;
  department: string | null;
  externalId: string | null;
  status: 'NOT_STARTED' | 'IN_PROGRESS' | 'SUBMITTED';
  attemptId: string | null;
  score: number | null;
  percentage: number | null;
  passed: boolean | null;
  rank: number | null;
  timeTakenSec: number | null;
  violationCount: number;
  submitReason: SubmitReasonName | null;
  submittedAt: string | null;
  /** Set when faculty gave a re-exam: the earlier attempt is kept as a record but no longer counts. */
  reexam?: ReexamInfo | null;
  /** Set when faculty changed the final total by hand (e.g. proxy). score/percentage already use it. */
  adjusted?: TotalAdjustment | null;
  /** Marks per exam section (same order as ExamAnalytics.sections); empty when not submitted. */
  sectionMarks?: number[];
}

export interface TotalAdjustment {
  /** The total that counts now. */
  marks: number;
  /** The total the marking gave before the change. */
  calculated: number | null;
  reason: string;
  at: string | null;
}

export interface ReexamInfo {
  /** The attempt that was set aside. */
  attemptId: string;
  grantedAt: string;
  reason: string;
  /** The fresh attempt may start until then (null = the exam's own window). */
  until: string | null;
  /** True once the student has started the fresh attempt. */
  used: boolean;
}

export interface QuestionStat {
  questionId: string;
  position: number;
  prompt: string;
  type: QuestionTypeName;
  topic: string | null;
  difficulty: DifficultyName;
  points: number;
  attempted: number;
  correct: number;
  correctPct: number;
  discrimination: number | null; // upper-27% minus lower-27% correct rate
  options: { id: string; text: string; count: number; isCorrect: boolean }[];
}

export interface ExamAnalytics {
  exam: ExamSummary;
  stats: {
    assigned: number;
    notStarted: number;
    inProgress: number;
    submitted: number;
    passed: number;
    passRate: number | null;
    avgPct: number | null;
    medianPct: number | null;
    highestPct: number | null;
    lowestPct: number | null;
    avgTimeSec: number | null;
    autoSubmitted: number;
    withViolations: number;
    codingPending: number; // submitted attempts whose coding answers await the code runner
  };
  distribution: { from: number; to: number; count: number }[];
  questions: QuestionStat[];
  /** True for read-only viewers while the exam hasn't ended (no question texts / answer keys yet). */
  questionsHidden: boolean;
  topics: { topic: string; avgPct: number; questions: number }[];
  departments: { department: string; submitted: number; avgPct: number; passRate: number }[];
  violationsByType: Record<string, number>;
  candidates: CandidateRow[];
  /** The exam's sections in order (empty when it has none). */
  sections?: { name: string; questions: number; maxMarks: number }[];
}

export interface AttemptDetail {
  candidate: CandidateRow;
  reviewHidden: boolean;
  review: ReviewItem[];
  events: { type: string; counted: boolean; occurredAt: string; detail?: string | null }[];
  ipAddress: string | null;
  userAgent: string | null;
  startedAt: string;
  deadlineAt: string | null;
  /** This attempt was set aside for a re-exam. */
  voided: { at: string; reason: string; until: string | null } | null;
  /** On-campus exams: where the student started. */
  location: { lat: number; lng: number; accuracyM: number | null; distanceM: number | null } | null;
  /** All of this student's attempts at the exam, newest first (to switch between them). */
  attempts: {
    id: string;
    attemptNo: number;
    percentage: number | null;
    status: 'IN_PROGRESS' | 'SUBMITTED';
    voided: boolean;
    submittedAt: string | null;
  }[];
}

/** Camera evidence photo (staff view). */
export interface ProctorSnapshotItem {
  id: string;
  eventType: string;
  takenAt: string;
  image: string; // data:image/jpeg;base64,…
}
