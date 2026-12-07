import { merge, object, or } from '@optique/core/constructs';
import { message } from '@optique/core/message';
import { multiple, optional, withDefault } from '@optique/core/modifiers';
import { argument, command, constant, flag, option } from '@optique/core/primitives';
import { string } from '@optique/core/valueparser';
import { run } from '@optique/run';
import { path as pathParser } from '@optique/run/valueparser';
import pc from 'picocolors';

import { type CommandOutcome, formatDiagnosticsHuman } from './diagnostics.ts';

const outputOptions = object(`Output options`, {
	json: withDefault(
		flag('--json', {
			description: message`emit machine-readable JSON output to stdout.`,
		}),
		false,
	),
});

const configOptions = object(`Configuration options`, {
	config: optional(
		option('-c', '--config', pathParser({ metavar: 'CONFIG' }), {
			description: message`path to the lexicon configuration file. defaults to searching upward for lex.config.ts or lex.config.js.`,
		}),
	),
});

const generateCommandSchema = command(
	'generate',
	merge(
		object({
			type: constant('generate'),
		}),
		configOptions,
		outputOptions,
	),
	{
		brief: message`generate TypeScript types and runtime validators`,
		description: message`reads owned lexicons and vendored dependencies and generates TypeScript type definitions and runtime validators.`,
	},
);

const pullCommandSchema = command(
	'pull',
	merge(
		object({
			type: constant('pull'),
			update: withDefault(
				flag('--update', {
					description: message`re-resolve matching sources/NSIDs from upstream and update files and lex.lock.json.`,
				}),
				false,
			),
			frozen: withDefault(
				flag('--frozen', {
					description: message`verify offline that config and on-disk files match lex.lock.json without writing; exits 2 on drift.`,
				}),
				false,
			),
			patterns: multiple(
				argument(string({ metavar: 'PATTERN' }), {
					description: message`optional NSID or .* wildcard patterns limiting --update.`,
				}),
			),
		}),
		configOptions,
		outputOptions,
	),
	{
		brief: message`sync dependencies with lockfile, update from upstream, or verify offline`,
		description: message`honors lex.lock.json by default, re-resolves upstream with --update [pattern...], or verifies offline with --frozen.`,
	},
);

const exportCommandSchema = command(
	'export',
	merge(
		object({
			type: constant('export'),
		}),
		configOptions,
		outputOptions,
	),
	{
		brief: message`export owned lexicons as canonical JSON`,
		description: message`exports owned lexicon documents (JSON or TS builders) as canonicalized JSON files.`,
	},
);

const checkCommandSchema = command(
	'check',
	merge(
		object({
			type: constant('check'),
		}),
		configOptions,
		outputOptions,
	),
	{
		brief: message`validate config, schemas, refinements, duplicates, and cross-document refs`,
		description: message`validates project configuration, all owned and dependency lexicon schemas, lint refinements, duplicates, and cross-document references locally.`,
	},
);

const resolveCommandSchema = command(
	'resolve',
	merge(
		object({
			type: constant('resolve'),
			nsid: argument(string({ metavar: 'NSID' }), {
				description: message`NSID to resolve over DNS, DID, PDS, and CAR proof verification.`,
			}),
		}),
		outputOptions,
	),
	{
		brief: message`resolve a lexicon NSID and inspect each verification hop`,
		description: message`walks DNS -> DID -> PDS -> sync.getRecord proof -> schema parse -> lint and reports each hop.`,
	},
);

const parser = or(
	generateCommandSchema,
	pullCommandSchema,
	exportCommandSchema,
	checkCommandSchema,
	resolveCommandSchema,
);

const parsed = run(parser, { programName: 'lex-cli', help: 'both' });

const emitOutcome = (outcome: CommandOutcome<unknown>, json: boolean, renderSummary?: () => void): void => {
	if (json) {
		process.stdout.write(`${JSON.stringify(outcome, null, 2)}\n`);
	} else {
		renderSummary?.();

		const formattedDiagnostics = formatDiagnosticsHuman(outcome.diagnostics);
		if (formattedDiagnostics.length > 0) {
			process.stderr.write(`${formattedDiagnostics}\n`);
		}
	}

	process.exitCode = outcome.exitCode;
};

switch (parsed.type) {
	case 'generate': {
		const { runGenerate } = await import('./commands/generate.ts');
		const outcome = await runGenerate({ configPath: parsed.config });
		emitOutcome(outcome, parsed.json, () => {
			if (outcome.ok && outcome.result !== undefined) {
				console.log(
					pc.green(
						`generated ${outcome.result.filesWritten} file(s) from ${outcome.result.lexiconCount} lexicon(s) in ${outcome.result.outdir}`,
					),
				);
			}
		});
		break;
	}

	case 'pull': {
		const { runPull } = await import('./commands/pull.ts');
		const outcome = await runPull({
			configPath: parsed.config,
			update: parsed.update,
			frozen: parsed.frozen,
			patterns: [...parsed.patterns],
		});
		emitOutcome(outcome, parsed.json, () => {
			const res = outcome.result;
			if (res === undefined) {
				return;
			}

			if (res.mode === 'frozen') {
				if (outcome.ok) {
					console.log(pc.green(`ok: verified ${res.unchanged.length} locked dependency lexicon(s)`));
				}
				return;
			}

			for (const nsid of res.added) {
				console.log(`${pc.green('+')} ${nsid}`);
			}
			for (const nsid of res.updated) {
				console.log(`${pc.cyan('~')} ${nsid}`);
			}
			for (const nsid of res.removed) {
				console.log(`${pc.red('-')} ${nsid}`);
			}
			for (const nsid of res.preserved) {
				console.log(`${pc.yellow('!')} ${nsid} ${pc.dim(`(preserved after upstream error)`)}`);
			}

			if (outcome.ok && res.added.length === 0 && res.updated.length === 0 && res.removed.length === 0) {
				if (res.mode === 'sync') {
					console.log(
						pc.green(
							`dependencies are up to date (${res.unchanged.length} locked); run "lex-cli pull --update" to check upstream`,
						),
					);
				} else {
					console.log(pc.green(`all ${res.unchanged.length} dependency lexicon(s) are already up to date`));
				}
			} else if (outcome.ok) {
				const parts: string[] = [];
				if (res.added.length > 0) {
					parts.push(`${res.added.length} added`);
				}
				if (res.updated.length > 0) {
					parts.push(`${res.updated.length} updated`);
				}
				if (res.removed.length > 0) {
					parts.push(`${res.removed.length} removed`);
				}
				if (res.unchanged.length > 0) {
					parts.push(`${res.unchanged.length} unchanged`);
				}
				console.log(pc.green(`pulled dependencies (${parts.join(', ')})`));
			}
		});
		break;
	}

	case 'export': {
		const { runExport } = await import('./commands/export.ts');
		const outcome = await runExport({ configPath: parsed.config });
		emitOutcome(outcome, parsed.json, () => {
			if (outcome.ok && outcome.result !== undefined && outcome.result.filesWritten > 0) {
				console.log(
					pc.green(`exported ${outcome.result.filesWritten} lexicon(s) to ${outcome.result.outdir}`),
				);
			}
		});
		break;
	}

	case 'check': {
		const { runCheck } = await import('./commands/check.ts');
		const outcome = await runCheck({ configPath: parsed.config });
		emitOutcome(outcome, parsed.json, () => {
			if (outcome.ok && outcome.result !== undefined) {
				const { ownedCount, dependencyCount, checkedRefsCount } = outcome.result;
				console.log(
					pc.green(
						`ok: checked ${ownedCount} owned lexicon(s), ${dependencyCount} dependency lexicon(s), ${checkedRefsCount} external ref(s)`,
					),
				);
			}
		});
		break;
	}

	case 'resolve': {
		const { runResolve } = await import('./commands/resolve.ts');
		const outcome = await runResolve({ nsid: parsed.nsid });
		emitOutcome(outcome, parsed.json, () => {
			if (outcome.result !== undefined) {
				for (const hop of outcome.result.hops) {
					const mark = hop.status === 'ok' ? pc.green('✓') : pc.red('✗');
					const label = pc.bold(hop.hop.padEnd(6));
					const detail = hop.detail !== undefined ? ` ${hop.detail}` : '';
					console.log(`${mark} ${label}${detail}`);
				}
			}
		});
		break;
	}
}
