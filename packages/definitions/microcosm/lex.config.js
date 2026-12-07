import { defineLexiconConfig } from '@atcute/lex-cli';

export default defineLexiconConfig({
	formatter: {
		type: 'lsp',
		command: 'oxfmt --lsp',
		passes: 2,
	},
	lexicons: ['lexicons-src/**/*.ts'],
	generate: {
		outdir: 'lib/lexicons/',
		modules: { importSuffix: '.ts' },
		clean: true,
	},
	export: {
		outdir: 'lexicons/',
		clean: true,
	},
});
