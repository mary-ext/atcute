// strips comments out of the JavaScript files in the current package's `dist/`. tsrs' `removeComments` isn't
// an option as it applies to declaration files too, where the JSDoc is needed for editor hovers.

import { globSync, readFileSync, writeFileSync } from 'node:fs';

import { parseSync } from 'oxc-parser';

/** matches annotations that bundlers rely on, e.g. `#__PURE__` */
const ANNOTATION_RE = /^\s*[#@]__[A-Z_]+__\s*$/;

const isLineBreak = (char: string): boolean => {
	return char === '' || char === '\n' || char === '\r';
};

const isIndent = (char: string): boolean => {
	return char === ' ' || char === '\t';
};

const stripComments = (filename: string, code: string): string => {
	const { comments, errors } = parseSync(filename, code);
	if (errors.length > 0) {
		throw new Error(`failed to parse ${filename}: ${errors[0].message}`);
	}

	let result = '';
	let pos = 0;

	for (const comment of comments) {
		if (ANNOTATION_RE.test(comment.value)) {
			continue;
		}

		let start = comment.start;
		while (start > pos && isIndent(code.charAt(start - 1))) {
			start--;
		}

		let end = comment.end;
		while (isIndent(code.charAt(end))) {
			end++;
		}

		// `pos` past the line's start means that an earlier comment on it was already stripped
		const startsLine = isLineBreak(code.charAt(start - 1)) || (start === pos && result.endsWith('\n'));
		const endsLine = isLineBreak(code.charAt(end));

		if (startsLine && endsLine) {
			// take the line break along, there's nothing left on this line
			if (code.charAt(end) === '\r') {
				end++;
			}
			if (code.charAt(end) === '\n') {
				end++;
			}

			result += code.slice(pos, start);
		} else if (startsLine) {
			// keep the indentation for the code that follows
			result += code.slice(pos, comment.start);
		} else if (endsLine) {
			result += code.slice(pos, start);
		} else {
			// a comment spanning multiple lines counts as a line break for semicolon insertion
			result += code.slice(pos, start) + (comment.value.includes('\n') ? '\n' : ' ');
		}

		pos = end;
	}

	return result + code.slice(pos);
};

const filenames = globSync('dist/**/*.js');
if (filenames.length === 0) {
	throw new Error(`no files found in dist/, was the package built?`);
}

for (const filename of filenames) {
	const code = readFileSync(filename, 'utf8');
	const stripped = stripComments(filename, code);

	if (stripped !== code) {
		writeFileSync(filename, stripped);
	}
}
