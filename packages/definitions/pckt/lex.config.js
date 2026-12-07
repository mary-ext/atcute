import { defineLexiconConfig } from '@atcute/lex-cli';

export default defineLexiconConfig({
	formatter: {
		type: 'lsp',
		command: 'oxfmt --lsp',
		passes: 2,
	},
	dependencies: {
		outdir: 'lexicons/',
		clean: true,
		sources: [
			{
				type: 'atproto',
				mode: 'authority',
				authority: 'pckt.blog',
			},
		],
	},
	generate: {
		outdir: 'lib/lexicons/',
		modules: { importSuffix: '.ts' },
		imports: ['@atcute/atproto'],
		clean: true,
	},
});
