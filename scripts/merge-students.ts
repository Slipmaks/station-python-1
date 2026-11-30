// Злити акаунти учня, який зайшов кілька разів під різними іменами, в один:
//   node --env-file=.env.production scripts/merge-students.ts <id, що лишається> <id дубліката>... [--name "Ім’я"] [--apply]
// Без --apply лише показує план. Лишається акаунт з першим id — разом з його PIN. Зірки — найкращі з усіх акаунтів,
// спроби переносяться всі, чернетки — новіші поверх старіших. Перед записом зберігає копію рядків у merge-backup-<час>.json.
import { writeFileSync } from 'node:fs';
import { createClient, type InValue } from '@libsql/client';
import { cleanName, nameKey } from '../src/lib/server/secrets.ts';

const args = process.argv.slice(2);
const apply = args.includes('--apply');
const ni = args.indexOf('--name');
const newName = ni >= 0 ? cleanName(args[ni + 1] ?? '') : '';
const ids = args.filter((a, i) => /^\d+$/.test(a) && (ni < 0 || i !== ni + 1)).map(Number);
const [keep, ...dups] = ids;
if (!process.env.DATABASE_URL || !keep || !dups.length || (ni >= 0 && !newName)) {
	console.error('Використання: scripts/merge-students.ts <id, що лишається> <id дубліката>... [--name "Ім’я"] [--apply]');
	process.exit(1);
}
const c = createClient({ url: process.env.DATABASE_URL, authToken: process.env.DATABASE_AUTH_TOKEN });
const rows = async (sql: string, a: InValue[] = ids) => (await c.execute({ sql, args: a })).rows;
const inIds = `(${ids.map(() => '?').join(',')})`;

const studs = await rows(`select * from students where id in ${inIds}`);
if (studs.length !== ids.length) throw new Error('Не всі id знайдено');
if (new Set(studs.map(s => s.class_id)).size > 1) throw new Error('Учні з різних класів');
const progress = await rows(`select * from progress where student_id in ${inIds} order by completed_at`);
const workspaces = await rows(`select * from workspaces where student_id in ${inIds} order by updated_at`);
const attempts = await rows(`select count(*) n from attempts where student_id in ${inIds}`);

// Для кожного відсіку — найкращий результат (за рівних зірок — раніший).
const first = new Map<string, (typeof progress)[number]>();
for (const p of progress) if (Number(p.stars) > Number(first.get(p.mission_id as string)?.stars ?? -1)) first.set(p.mission_id as string, p);

// Чернетки: новіший робочий стан перекриває старіший, показані сертифікати — об’єднання.
const ws = { code: {}, prog: {}, step: {}, celebrated: [] as string[] };
for (const w of workspaces) {
	const d = JSON.parse(w.data as string);
	for (const k of ['code', 'prog', 'step'] as const) Object.assign(ws[k], d[k]);
	ws.celebrated = [...new Set([...ws.celebrated, ...(d.celebrated ?? [])])];
}

const keeper = studs.find(s => s.id === keep)!;
const name = newName || (keeper.name as string);
console.log(`Лишається: #${keep} «${keeper.name}»${name !== keeper.name ? ` → «${name}»` : ''} (PIN цього акаунта)`);
for (const s of studs) if (s.id !== keep) console.log(`Видаляється: #${s.id} «${s.name}»`);
console.log(`Відсіків: ${first.size}, зірок: ${[...first.values()].reduce((n, p) => n + Number(p.stars), 0)}, спроб: ${attempts[0].n}`);
if (!apply) process.exit(console.log('Це план. Щоб виконати — додай --apply.'));

const backup = `merge-backup-${Date.now()}.json`;
writeFileSync(backup, JSON.stringify({ students: studs, progress, workspaces }, null, 1));
const d = dups.map(() => '?').join(',');
await c.batch([
	{ sql: `update attempts set student_id = ? where student_id in (${d})`, args: [keep, ...dups] },
	{ sql: `delete from progress where student_id in ${inIds}`, args: ids },
	...[...first.values()].map(p => ({ sql: 'insert into progress (student_id, mission_id, stars, completed_at) values (?, ?, ?, ?)', args: [keep, p.mission_id, p.stars, p.completed_at] })),
	{ sql: `delete from workspaces where student_id in ${inIds}`, args: ids },
	...(workspaces.length ? [{ sql: 'insert into workspaces (student_id, data, updated_at) values (?, ?, ?)', args: [keep, JSON.stringify(ws), Date.now()] }] : []),
	{ sql: `delete from sessions where student_id in (${d})`, args: dups },
	{ sql: `delete from students where id in (${d})`, args: dups },
	{ sql: 'update students set name = ?, name_key = ? where id = ?', args: [name, nameKey(name), keep] }
], 'write');
console.log(`Готово. Копія старих рядків: ${backup}`);
