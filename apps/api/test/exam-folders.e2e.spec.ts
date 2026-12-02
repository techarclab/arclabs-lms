import type { INestApplication } from '@nestjs/common';
import { createTestApp, makeUser, orgApi, resetDb } from './helpers';
import type { PrismaService } from '../src/prisma/prisma.service';

describe('Exam folders (Semester 1, Semester 2…)', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let orgA: string;
  let tok: string;
  const faculty = () => orgApi(app, tok, orgA);

  beforeAll(async () => {
    ({ app, prisma } = await createTestApp());
    await resetDb(prisma);
    orgA = (await prisma.organization.create({ data: { name: 'College', slug: 'college' } })).id;
    tok = (await makeUser(prisma, { memberOf: [{ orgId: orgA, roles: ['INSTRUCTOR'] }] })).token;
    await makeUser(prisma, { memberOf: [{ orgId: orgA, roles: ['LEARNER'] }] });
  });
  afterAll(async () => {
    await app.close();
  });

  it('files exams in folders, lists them per folder, and needs a folder to publish', async () => {
    const old = (await faculty().post('/exams', { title: 'Mid term', folder: 'Semester 1' })).body;
    expect(old.folder).toBe('Semester 1');
    const loose = (await faculty().post('/exams', { title: 'Pre assignment' })).body;
    expect(loose.folder).toBeNull();
    expect(loose.publishIssues).toContain(
      'Choose the folder for this exam (e.g. Semester 2) in Settings',
    );

    const q = (
      await faculty().post('/questions', {
        type: 'TRUE_FALSE',
        prompt: 'IIoT stands for Industrial IoT',
        answer: true,
      })
    ).body.id;
    await faculty().put(`/exams/${loose.id}/questions`, { questionIds: [q] });
    await faculty().put(`/exams/${loose.id}/audience`, { assignToAll: true });
    const now = Date.now();
    await faculty().patch(`/exams/${loose.id}`, {
      startsAt: new Date(now - 60_000).toISOString(),
      endsAt: new Date(now + 3_600_000).toISOString(),
    });
    const blocked = await faculty().post(`/exams/${loose.id}/publish`);
    expect(blocked.status).toBe(400);
    expect(JSON.stringify(blocked.body)).toContain('Choose the folder');
    await faculty().patch(`/exams/${loose.id}`, { folder: '  Semester 2 ' });
    const pub = await faculty().post(`/exams/${loose.id}/publish`);
    expect(pub.body.error ?? null).toBeNull();

    // A published exam can still be moved to another folder.
    const moved = await faculty().patch(`/exams/${loose.id}`, { folder: 'Semester 2 – IIoT' });
    expect(moved.body.folder).toBe('Semester 2 – IIoT');
    await faculty().patch(`/exams/${loose.id}`, { folder: 'Semester 2' });

    expect((await faculty().get('/exams/folders')).body).toEqual({
      folders: [
        { name: 'Semester 1', count: 1 },
        { name: 'Semester 2', count: 1 },
      ],
      unfiled: 0,
    });
    const sem2 = await faculty().get('/exams').query({ folder: 'Semester 2' });
    expect(sem2.body.data.map((e: { title: string }) => e.title)).toEqual(['Pre assignment']);
    const none = await faculty().get('/exams').query({ folder: '__none__' });
    expect(none.body.data).toHaveLength(0);
  });
});
