import { DatabaseSync } from 'node:sqlite';

import type { LabelFields, LabelRow, LabelSource } from '../index.ts';

// this is the recipe from the README, keep them in sync

/** opens a database with a table for labels */
export const openDatabase = (path = ':memory:'): DatabaseSync => {
	const db = new DatabaseSync(path);

	db.exec(`
		create table if not exists labels (
			seq integer primary key autoincrement,
			uri text not null,
			cid text not null default '',
			val text not null,
			neg integer not null default 0,
			cts text not null,
			exp text,
			sig blob,
			unique (uri, cid, val)
		)
	`);

	return db;
};

/** reads labels from the database */
export const createSource = (db: DatabaseSync): LabelSource => {
	return {
		getLatestSeq() {
			const row = db.prepare(`select seq from sqlite_sequence where name = 'labels'`).get();
			return Number(row?.seq ?? 0);
		},
		list({ after, limit, uris }) {
			let filter = `seq > ?`;
			const params: (string | number)[] = [after];

			if (uris !== undefined) {
				const matches: string[] = [];

				for (const uri of uris.exact) {
					matches.push(`uri = ?`);
					params.push(uri);
				}
				for (const prefix of uris.prefixes) {
					matches.push(`(uri >= ? and uri < ? || char(0x10ffff))`);
					params.push(prefix, prefix);
				}

				filter += ` and (${matches.join(' or ')})`;
			}

			const rows = db
				.prepare(`select * from labels where ${filter} order by seq limit ?`)
				.all(...params, limit);
			// oxlint-disable-next-line typescript/no-unsafe-type-assertion -- matches the table above
			return rows as unknown as LabelRow[];
		},
	};
};

/** adds a label, unless it's already there. returns whether it was added */
export const putLabel = (
	db: DatabaseSync,
	{ uri, cid, val, neg, exp }: Omit<LabelFields, 'cts'>,
): boolean => {
	const statement = db.prepare(`
		insert or replace into labels (uri, cid, val, neg, cts, exp)
		select :uri, :cid, :val, :neg, :cts, :exp
		where not exists (
			select 1 from labels
			where uri = :uri and cid = :cid and val = :val and neg = :neg and exp is :exp
		)
	`);

	const { changes } = statement.run({
		uri,
		cid: cid ?? '',
		val,
		neg: neg ? 1 : 0,
		cts: new Date().toISOString(),
		exp: exp ?? null,
	});

	return changes > 0;
};
