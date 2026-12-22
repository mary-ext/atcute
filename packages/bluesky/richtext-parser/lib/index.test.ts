import { describe, expect, it } from 'vitest';

import { type Token, tokenize } from './index.ts';

// #region compact notation

/**
 * token without its `raw`: a plain string for text, and `[type, value]` for everything else, where the value
 * of a container is its children.
 */
type Compact = string | [type: Token['type'], value: string | Compact[], url?: string];

const mention = (handle: string): Compact => ['mention', handle];
const topic = (name: string): Compact => ['topic', name];
const cashtag = (name: string): Compact => ['cashtag', name];
const emote = (name: string): Compact => ['emote', name];
const escape = (char: string): Compact => ['escape', char];
const autolink = (url: string): Compact => ['autolink', url];
const code = (content: string): Compact => ['code', content];
const link = (url: string, ...children: Compact[]): Compact => ['link', children, url];
const em = (...children: Compact[]): Compact => ['emphasis', children];
const strong = (...children: Compact[]): Compact => ['strong', children];
const underline = (...children: Compact[]): Compact => ['underline', children];
const del = (...children: Compact[]): Compact => ['delete', children];

const compact = (token: Token): Compact => {
	switch (token.type) {
		case 'text': {
			return token.content;
		}
		case 'escape': {
			return [token.type, token.escaped];
		}
		case 'mention': {
			return [token.type, token.handle];
		}
		case 'topic':
		case 'cashtag':
		case 'emote': {
			return [token.type, token.name];
		}
		case 'autolink': {
			return [token.type, token.url];
		}
		case 'code': {
			return [token.type, token.content];
		}
		case 'link': {
			return [token.type, token.children.map(compact), token.url];
		}
		case 'strong':
		case 'emphasis':
		case 'underline':
		case 'delete': {
			return [token.type, token.children.map(compact)];
		}
	}
};

const joinRaw = (tokens: Token[]): string => tokens.map((token) => token.raw).join('');

/** checks that no source text is lost, at every level of nesting */
const expectLossless = (tokens: Token[], source: string): void => {
	expect(joinRaw(tokens)).toBe(source);

	for (const token of tokens) {
		if (token.type === 'text') {
			expect(token.content).toBe(token.raw);
		} else if ('children' in token) {
			const inner = joinRaw(token.children);

			expect(token.raw).toContain(inner);
			expectLossless(token.children, inner);
		}
	}
};

const parse = (source: string): Compact[] => {
	const tokens = tokenize(source);
	expectLossless(tokens, source);

	return tokens.map(compact);
};

const cases = (rows: [source: string, ...expected: Compact[]][]): void => {
	it.each(rows.map(([source, ...expected]) => ({ source, expected })))('$source', ({ source, expected }) => {
		expect(parse(source)).toEqual(expected);
	});
};

// #endregion

describe('token shapes', () => {
	const children = [{ type: 'text', raw: 'x', content: 'x' }];

	it.each([
		{ type: 'text', raw: 'x', content: 'x' },
		{ type: 'escape', raw: '\\*', escaped: '*' },
		{ type: 'mention', raw: '@x.co', handle: 'x.co' },
		{ type: 'topic', raw: '#x', name: 'x' },
		{ type: 'cashtag', raw: '$X', name: 'X' },
		{ type: 'emote', raw: ':x:', name: 'x' },
		{ type: 'autolink', raw: 'https://x.co', url: 'https://x.co' },
		{ type: 'code', raw: '`x`', content: 'x' },
		{ type: 'link', raw: '[x](x.co)', url: 'x.co', children },
		{ type: 'emphasis', raw: '*x*', children },
		{ type: 'strong', raw: '**x**', children },
		{ type: 'underline', raw: '__x__', children },
		{ type: 'delete', raw: '~~x~~', children },
	])('$type', (token) => {
		expect(tokenize(token.raw)).toEqual([token]);
	});
});

it('returns no tokens for an empty string', () => {
	expect(tokenize('')).toEqual([]);
});

describe('plain text and escapes', () => {
	cases([
		['hello world', 'hello world'],
		['\n', '\n'],
		['\\@bsky.app', escape('@'), 'bsky.app'],
		['\\＠bsky.app', escape('＠'), 'bsky.app'],
		['\\h', '\\h'],
		['\\', '\\'],
	]);
});

describe('mentions', () => {
	cases([
		['@bsky.app', mention('bsky.app')],
		['＠bsky.app', mention('bsky.app')],
		['@example.co.id', mention('example.co.id')],
		['hello@bsky.app', 'hello@bsky.app'],
		['hello(@bsky.app', 'hello(', mention('bsky.app')],
		['@bsky.app.', mention('bsky.app'), '.'],
		['@bsky.app@', '@bsky.app@'],
		['@@bsky.app', '@@bsky.app'],
		['@@@bsky.app', '@@@bsky.app'],
		['@(@bsky.app', '@(', mention('bsky.app')],
		['@(@@bsky.app', '@(@@bsky.app'],
		['hello @bsky.app@', 'hello @bsky.app@'],
		['@bsky.app.@', mention('bsky.app'), '.@'],
		['(@bsky.app)', '(', mention('bsky.app'), ')'],
		['hello @bsky.app hello', 'hello ', mention('bsky.app'), ' hello'],
		['@abc.com @bca.com', mention('abc.com'), ' ', mention('bca.com')],
	]);
});

describe('topics', () => {
	cases([
		['#cool', topic('cool')],
		['＃cool', topic('cool')],
		['#123', '#123'],
		['#123cool', topic('123cool')],
		['#cool123', topic('cool123')],
		['hello#cool', 'hello#cool'],
		['hello(#cool', 'hello(', topic('cool')],
		['#cool.', topic('cool'), '.'],
		['#cool#', '#cool#'],
		['hello #cool#', 'hello #cool#'],
		['#cool.#', topic('cool'), '.#'],
		['hello #cool hello', 'hello ', topic('cool'), ' hello'],
		['#abc #def', topic('abc'), ' ', topic('def')],
		// keycap emoji, which start with a number sign
		['#\ufe0f\u20e3', '#\ufe0f\u20e3'],
		['#\u20e3', '#\u20e3'],
	]);
});

describe('cashtags', () => {
	cases([
		['$AAPL', cashtag('AAPL')],
		['＄AAPL', cashtag('AAPL')],
		['$aapl', cashtag('aapl')],
		['$DOGE2', cashtag('DOGE2')],
		['$LONGNAME', cashtag('LONGNAME')],
		['$LONGNAMES', '$LONGNAMES'],
		['$123', '$123'],
		['hello$AAPL', 'hello$AAPL'],
		['hello($AAPL', 'hello(', cashtag('AAPL')],
		['$AAPL.', cashtag('AAPL'), '.'],
		['$AAPL$', '$AAPL$'],
		['hello $AAPL$', 'hello $AAPL$'],
		['$AAPL.$', cashtag('AAPL'), '.$'],
		['hello $AAPL hello', 'hello ', cashtag('AAPL'), ' hello'],
		['$AAPL $MSFT', cashtag('AAPL'), ' ', cashtag('MSFT')],
	]);
});

describe('emotes', () => {
	cases([
		[':foo:', emote('foo')],
		[':foo::bar:', emote('foo'), emote('bar')],
		[':foo-bar_1:', emote('foo-bar_1')],
		[':foo bar:', ':foo bar:'],
		[':::', ':::'],
		['::::', '::::'],
	]);
});

describe('autolinks', () => {
	cases([
		['https://example.com', autolink('https://example.com')],
		['http://example.com', autolink('http://example.com')],
		['https://', 'https://'],
		['https://example.com/.', autolink('https://example.com/'), '.'],
		['https://example.com/,;.', autolink('https://example.com/'), ',;.'],
		['https://example.com/.)', autolink('https://example.com/.'), ')'],
		['https://example.com/.))', autolink('https://example.com/.)'), ')'],
		['https://foo.com/thing_cool)', autolink('https://foo.com/thing_cool'), ')'],
		['https://foo.com/thing_(cool)', autolink('https://foo.com/thing_(cool)')],
		['abchttps://example.com/', 'abc', autolink('https://example.com/')],
		['https://example.com/commit/\ncaaa495', autolink('https://example.com/commit/'), '\ncaaa495'],
	]);
});

describe('links', () => {
	cases([
		['[abc](https://google.com)', link('https://google.com', 'abc')],
		['[abc](a.co)[def](b.co)', link('a.co', 'abc'), link('b.co', 'def')],
		['[abc[def](example.com)', '[abc', link('example.com', 'def')],
		['[abc]def](example.com)', link('example.com', 'abc]def')],
		['[abc[]def](example.com)', link('example.com', 'abc[]def')],
		['[**mixed** formatting](example.com)', link('example.com', strong('mixed'), ' formatting')],
		['[abc]', '[abc]'],
		['[abc](a b)', '[abc](a b)'],
		// titles are accepted, but not exposed
		['[abc](a.co "title")', link('a.co', 'abc')],
		["[abc](a.co 'title')", link('a.co', 'abc')],
		['[abc]( <a.co> )', link('a.co', 'abc')],
		['[abc](a.co/(b))', link('a.co/(b)', 'abc')],
		// only escaped punctuation is unescaped
		['[abc](a.co/\\)\\_\\b)', link('a.co/)_\\b', 'abc')],
	]);
});

describe('delete', () => {
	cases([
		['~~strike~~', del('strike')],
		['~strike~', '~strike~'],
		['~~', '~~'],
		['~~~~', '~~~~'],
		['~~ ~~', del(' ')],
		['foo~~bar~~', 'foo', del('bar')],
		['~~ strike~~', del(' strike')],
		['~~~strike~~', del('~strike')],
		['~~strike~~~', del('strike'), '~'],
		[
			'hello ~~@alice.bsky.social~~ @bob.bsky.social!',
			'hello ',
			del(mention('alice.bsky.social')),
			' ',
			mention('bob.bsky.social'),
			'!',
		],
	]);
});

describe('emphasis and strong', () => {
	cases([
		['*a*', em('a')],
		['**a**', strong('a')],
		['***a***', em(strong('a'))],
		['***a** but then not*', em(strong('a'), ' but then not')],
		['*a **b***', em('a ', strong('b'))],
		['**a *b***', strong('a ', em('b'))],
		['foo*bar*', 'foo', em('bar')],
		['foo*bar*buzz', 'foo', em('bar'), 'buzz'],
		['foo*bar *', 'foo*bar *'],
		['***foo**', strong('*foo')],
		['**foo***', strong('foo*')],
		['* *', '* *'],
		['****', '****'],
		['hello **world**!', 'hello ', strong('world'), '!'],
	]);
});

// unlike asterisks, underscores need a word boundary, and allow whitespace next to them
describe('emphasis and underline', () => {
	cases([
		['_a_', em('a')],
		['__a__', underline('a')],
		['___a___', em(underline('a'))],
		['___a__ but then not_', em(underline('a'), ' but then not')],
		['_a __b___', em('a ', underline('b'))],
		['__a _b___', underline('a ', em('b'))],
		['foo_bar_', 'foo', em('bar')],
		['foo__bar__', 'foo', underline('bar')],
		['foo_bar_buzz', 'foo_bar_buzz'],
		['foo_bar _', 'foo', em('bar ')],
		['_ _', em(' ')],
		['__ __', underline(' ')],
		['__', '__'],
		['____', '____'],
		['\\__a__', escape('_'), '_a__'],
		['foo\\__bar__', 'foo', escape('_'), '_bar__'],
	]);
});

describe('code', () => {
	cases([
		['`code`', code('code')],
		['``code``', code('code')],
		['````foo`bar````', code('foo`bar')],
		['``a`', '``a`'],
		['`a``', '`a``'],
		['`**a** @bsky.app`', code('**a** @bsky.app')],
		// padding is only dropped where it separates a backtick from the fence
		['`` `a` ``', code('`a`')],
		['` a `', code(' a ')],
	]);
});

it('never loses text on arbitrary markup', () => {
	const pieces = [
		...'* _ ~ ` [ ] ( ) \\ : \n " < > a b 1'.split(' '),
		' ',
		'**',
		'__',
		'~~',
		'```',
		'](',
		'@a.co',
		'#b',
		'$C',
		'https://d.e',
		'🦋',
	];

	// a fixed linear congruential generator, so that a failure can be reproduced
	let seed = 1;
	const next = (max: number): number => {
		seed = (Math.imul(seed, 1_103_515_245) + 12_345) >>> 0;
		return (seed >>> 16) % max;
	};

	for (let i = 0; i < 1_000; i++) {
		const source = Array.from({ length: 1 + next(24) }, () => pieces[next(pieces.length)]!).join('');

		expectLossless(tokenize(source), source);
	}
});

// #region pathological inputs

const measureDepth = (tokens: Token[]): number => {
	return Math.max(0, ...tokens.map((token) => ('children' in token ? 1 + measureDepth(token.children) : 0)));
};

const measureTime = (source: string): number => {
	let fastest = Infinity;
	for (let i = 0; i < 5; i++) {
		const start = performance.now();
		tokenize(source);
		fastest = Math.min(fastest, performance.now() - start);
	}

	return fastest;
};

/** measures how many times longer parsing takes when the input grows eightfold */
const measureGrowth = (generate: (n: number) => string): number => {
	const small = generate(500);
	const large = generate(4_000);

	// the first runs of a pattern include compiling it
	measureTime(small);

	return measureTime(large) / measureTime(small);
};

interface PathologicalInput {
	name: string;
	/** whether it parses to a single text token */
	isText?: boolean;
	/** type of token which looks like it's there, but is never closed */
	absent?: Token['type'];
	generate: (n: number) => string;
}

describe('pathological inputs', () => {
	const inputs: PathologicalInput[] = [
		{ name: 'unclosed asterisks', isText: true, generate: (n) => '*'.repeat(n) + 'x' },
		{ name: 'unclosed underscores', isText: true, generate: (n) => '_'.repeat(n) + 'x' },
		{ name: 'underscores only', isText: true, generate: (n) => '_'.repeat(n) },
		{ name: 'unclosed delete with spaces', isText: true, generate: (n) => '~~' + ' '.repeat(n) + 'x' },
		{ name: 'unclosed brackets', isText: true, generate: (n) => '['.repeat(n) + '[a]'.repeat(n) },
		{ name: 'closing brackets', isText: true, generate: (n) => '[' + ']'.repeat(n) + 'x' },
		{ name: 'unclosed link titles', isText: true, generate: (n) => '[a](u "'.repeat(n) },
		{ name: 'unclosed backticks', isText: true, generate: (n) => '`'.repeat(n) + 'a' },
		{ name: 'escaped parentheses in a link', absent: 'link', generate: (n) => '[x](' + '(\\)'.repeat(n) },
		{
			name: 'escaped parentheses with text in a link',
			absent: 'link',
			generate: (n) => '[x](' + '(a\\)'.repeat(n),
		},
		{ name: 'escaped backticks', absent: 'code', generate: (n) => '`>' + '\\``'.repeat(n) },
		{ name: 'nested asterisks', generate: (n) => '*'.repeat(n) + 'a' + '*'.repeat(n) },
		{ name: 'nested links', generate: (n) => '['.repeat(n) + 'a' + '](u)'.repeat(n) },
	];

	// linear parsing takes 8 times as long, and quadratic parsing 64 times
	it.each(inputs)('parses $name in linear time', ({ generate }) => {
		expect(measureGrowth(generate)).toBeLessThan(24);
	});

	it.each(inputs)('keeps $name intact', ({ isText, absent, generate }) => {
		const source = generate(100);
		const tokens = tokenize(source);

		expectLossless(tokens, source);
		if (isText) {
			expect(tokens.map(compact)).toEqual([source]);
		}
		if (absent !== undefined) {
			expect(tokens.map((token) => token.type)).not.toContain(absent);
		}
	});

	it('limits nesting', () => {
		expect(measureDepth(tokenize('*'.repeat(200) + 'a' + '*'.repeat(200)))).toBe(32);
		expect(measureDepth(tokenize('['.repeat(200) + 'a' + '](u)'.repeat(200)))).toBeLessThanOrEqual(32);
	});
});

// #endregion
