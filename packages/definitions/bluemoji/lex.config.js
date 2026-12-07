import { defineLexiconConfig } from '@atcute/lex-cli';

export default defineLexiconConfig({
	formatter: {
		type: 'lsp',
		command: 'oxfmt --lsp',
		passes: 2,
	},
	lexicons: ['lexicons/**/*.json'],
	// dependencies: {
	// 	outdir: 'lexicons/',
	// 	clean: true,
	// 	sources: [
	// 		{
	// 			type: 'git',
	// 			remote: 'https://github.com/aendra-rininsland/bluemoji.git',
	// 			pattern: ['schema/**/*.json'],
	// 		},
	// 	],
	// },
	generate: {
		outdir: 'lib/lexicons/',
		modules: { importSuffix: '.ts' },
		imports: ['@atcute/atproto', '@atcute/bluesky'],
		clean: true,
	},
});
