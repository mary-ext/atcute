import { merge, object, or } from '@optique/core/constructs';
import { message } from '@optique/core/message';
import { optional, withDefault } from '@optique/core/modifiers';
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
		}),
		configOptions,
		outputOptions,
	),
	{
		brief: message`pull vendored lexicon dependencies from configured sources`,
		description: message`fetches vendored third-party lexicon documents from configured git or atproto sources.`,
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
		const outcome = await runPull({ configPath: parsed.config });
		emitOutcome(outcome, parsed.json, () => {
			if (outcome.ok && outcome.result !== undefined) {
				console.log(pc.green(`pulled ${outcome.result.filesWritten} lexicon(s) to ${outcome.result.outdir}`));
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
