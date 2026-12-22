import * as v from '@atcute/lexicons/validations';

import { afterEach, describe, expect, it, vi } from 'vitest';

import { NormalizedCache, type NormalizedCacheOptions } from './store.ts';

const profileSchema = v.object({
	$type: v.optional(v.literal('com.example.defs#profile')),
	did: v.string(),
	name: v.optional(v.string()),
});

const postSchema = v.object({
	$type: v.optional(v.literal('com.example.defs#post')),
	uri: v.string(),
	likes: v.integer(),
	author: v.optional(profileSchema),
});

type Post = v.InferOutput<typeof postSchema>;
type Profile = v.InferOutput<typeof profileSchema>;

const definePosts = (cache: NormalizedCache) => cache.define({ schema: postSchema, key: (post) => post.uri });
const defineProfiles = (cache: NormalizedCache) => {
	cache.define({ schema: profileSchema, key: (profile) => profile.did });
};

const setup = (options?: NormalizedCacheOptions) => {
	const cache = new NormalizedCache(options);
	definePosts(cache);
	defineProfiles(cache);

	return cache;
};

const ALICE = 'did:web:alice.test';
const createPost = (uri = 'a', likes = 1): Post => ({ uri, likes });
const createProfile = (name: string): Profile => ({ did: ALICE, name });

describe('define()', () => {
	it('rejects types which are already defined', () => {
		expect(() => definePosts(setup())).toThrow('"com.example.defs#post" is already defined');
	});

	it('rejects schemas without a type', () => {
		const schema = v.object({ foo: v.string() });

		expect(() => new NormalizedCache().define({ schema, key: (value) => value.foo })).toThrow(
			'schema must have a $type literal field',
		);
	});

	it('applies to normalizers created before it', () => {
		const cache = new NormalizedCache();
		const normalize = cache.normalizer(v.object({ post: postSchema }));

		normalize({ post: createPost() });
		expect(cache.has(postSchema, 'a')).toBe(false);

		definePosts(cache);
		const { post } = normalize({ post: createPost() });
		expect(cache.get(postSchema, 'a')).toBe(post);
	});

	it('is needed before using a type', () => {
		const cache = new NormalizedCache();

		expect(cache.get(postSchema, 'a')).toBe(undefined);
		expect(cache.has(postSchema, 'a')).toBe(false);
		expect(cache.getAll(postSchema)).toEqual(new Map());
		expect(cache.update(postSchema, 'a', (post) => post)).toBe(false);
		expect(cache.delete(postSchema, 'a')).toBe(false);
		expect(() => cache.deleteType(postSchema)).not.toThrow();

		expect(() => cache.set(postSchema, 'a', createPost())).toThrow('schema is not registered');
		expect(() => cache.subscribe(postSchema, 'a', () => {})).toThrow('schema is not registered');
		expect(() => cache.subscribeType(postSchema, () => {})).toThrow('schema is not registered');
	});
});

describe('entities', () => {
	it('can be set, retrieved and deleted', () => {
		const cache = setup();
		const [a, b] = [createPost('a'), createPost('b')];

		cache.set(postSchema, 'a', a);
		cache.set(postSchema, 'b', b);

		expect(cache.get(postSchema, 'a')).toBe(a);
		expect(cache.has(postSchema, 'a')).toBe(true);
		expect(cache.getAll(postSchema)).toEqual(new Map(Object.entries({ a, b })));

		expect(cache.delete(postSchema, 'a')).toBe(true);
		expect(cache.delete(postSchema, 'a')).toBe(false);
		expect(cache.get(postSchema, 'a')).toBe(undefined);
		expect(cache.has(postSchema, 'a')).toBe(false);
	});

	it('are updated in place', () => {
		const cache = setup();
		const post = createPost('a', 1);
		cache.set(postSchema, 'a', post);

		cache.set(postSchema, 'a', createPost('a', 2));
		expect(cache.get(postSchema, 'a')).toBe(post);
		expect(post.likes).toBe(2);

		expect(cache.update(postSchema, 'a', (prev) => ({ ...prev, likes: prev.likes + 1 }))).toBe(true);
		expect(cache.get(postSchema, 'a')).toBe(post);
		expect(post.likes).toBe(3);

		expect(cache.update(postSchema, 'missing', (prev) => prev)).toBe(false);
	});

	it('can be deleted by type, or altogether', () => {
		const cache = setup();
		const post = createPost();
		const profile = createProfile('alice');
		cache.set(postSchema, 'a', post);
		cache.set(profileSchema, ALICE, profile);

		cache.deleteType(postSchema);
		expect(cache.getAll(postSchema).size).toBe(0);
		expect(cache.getAll(profileSchema).size).toBe(1);

		cache.set(postSchema, 'a', post);
		cache.clear();
		expect(cache.getAll(postSchema).size).toBe(0);
		expect(cache.getAll(profileSchema).size).toBe(0);
	});

	it.each([
		['set()', (cache: NormalizedCache, post: Post) => cache.set(postSchema, post.uri, post)],
		['normalize()', (cache: NormalizedCache, post: Post) => void cache.normalize(postSchema, post)],
	])('are wrapped once when first stored by %s', (_name, store) => {
		// a proxy like what reactive state libraries return
		const wrapEntity = vi.fn((entity: unknown) => new Proxy(Object(entity), {}));
		const cache = setup({ wrapEntity });

		const post = createPost();
		store(cache, post);

		const wrapped = cache.get(postSchema, 'a');
		expect(wrapEntity).toHaveBeenCalledExactlyOnceWith(post);
		expect(wrapped).toBe(wrapEntity.mock.results[0]!.value);

		store(cache, createPost('a', 2));
		expect(wrapEntity).toHaveBeenCalledOnce();
		expect(cache.get(postSchema, 'a')).toBe(wrapped);
		expect(wrapped!.likes).toBe(2);
	});
});

describe('normalize()', () => {
	/** normalizes a value holding a post in some way, gives the value and the cached post */
	const normalize = <T extends v.BaseSchema>(schema: T, data: v.InferOutput<T>) => {
		const cache = setup();
		const result = cache.normalize(schema, data);

		return { cache, result, cached: cache.get(postSchema, 'a') };
	};

	it.each([
		['itself', postSchema, (post: unknown) => post],
		['an array', v.array(postSchema), (post: unknown) => [post]],
		['an object', v.object({ post: postSchema }), (post: unknown) => ({ post })],
		['an optional field', v.object({ post: v.optional(postSchema) }), (post: unknown) => ({ post })],
		['a nullable field', v.object({ post: v.nullable(postSchema) }), (post: unknown) => ({ post })],
		['a union', v.variant([postSchema, profileSchema]), (post: unknown) => post],
	])('swaps in the cached entity within %s', (_name, schema, wrap) => {
		const cache = setup();
		const existing = createPost('a', 1);
		cache.set(postSchema, 'a', existing);

		const incoming = { $type: 'com.example.defs#post' as const, ...createPost('a', 2) };
		const result = cache.normalize<v.BaseSchema>(schema, wrap(incoming));

		// compares by reference, since every part is made of the same values
		expect(result).toEqual(wrap(expect.toSatisfy((value) => value === existing)));
		expect(existing.likes).toBe(2);
	});

	it.each([
		['an absent field', v.object({ post: v.optional(postSchema) }), {}],
		['null', v.object({ post: v.nullable(postSchema) }), { post: null }],
		['an unknown type', v.variant([postSchema]), { $type: 'com.example.defs#future' }],
		['no entities at all', v.object({ cursor: v.string() }), { cursor: 'a' }],
		['an array of primitives', v.array(v.string()), ['a']],
	])('returns data as is when it has %s', (_name, schema, data) => {
		expect(normalize<v.BaseSchema>(schema, data).result).toBe(data);
	});

	it('leaves the data it was given untouched', () => {
		const cache = setup();
		cache.set(postSchema, 'a', createPost());

		const data = { feed: [{ post: createPost() }] };
		const snapshot = structuredClone(data);
		const [item] = data.feed;

		const result = cache.normalize(v.object({ feed: v.array(v.object({ post: postSchema })) }), data);

		expect(result).not.toBe(data);
		expect(data).toEqual(snapshot);
		expect(data.feed[0]).toBe(item);
	});

	it('normalizes entities within entities, sharing them', () => {
		const { cache, result } = normalize(v.array(postSchema), [
			{ ...createPost('a'), author: createProfile('alice') },
			{ ...createPost('b'), author: createProfile('alice, renamed') },
		]);

		const profile = cache.get(profileSchema, ALICE);
		expect(profile).toEqual(createProfile('alice, renamed'));
		expect(result[0]!.author).toBe(profile);
		expect(result[1]!.author).toBe(profile);
	});

	it('handles recursive schemas', () => {
		interface Thread {
			post: Post;
			replies: Thread[];
		}

		// oxlint-disable-next-line typescript/no-unsafe-type-assertion -- refers to itself
		const threadSchema: v.BaseSchema<Thread> = v.object({
			post: postSchema,
			get replies() {
				return v.array(threadSchema);
			},
		}) as any;

		const { cached, result } = normalize(threadSchema, {
			post: createPost('a', 1),
			replies: [{ post: createPost('b'), replies: [{ post: createPost('a', 2), replies: [] }] }],
		});

		expect(result.post).toBe(cached);
		expect(result.replies[0]!.replies[0]!.post).toBe(cached);
		expect(cached!.likes).toBe(2);
	});

	it('merges using the function given by the definition', () => {
		const cache = new NormalizedCache();
		cache.define({
			schema: postSchema,
			key: (post) => post.uri,
			merge: (existing, incoming) => ({ likes: Math.max(existing.likes, incoming.likes) }),
		});

		const post = cache.normalize(postSchema, createPost('a', 5));
		cache.normalize(postSchema, createPost('a', 3));
		expect(post.likes).toBe(5);

		cache.normalize(postSchema, createPost('a', 8));
		expect(post.likes).toBe(8);
	});
});

describe('subscriptions', () => {
	it('hear about every change to their entity', () => {
		const cache = setup();
		const post = createPost();
		const onPost = vi.fn();
		const onType = vi.fn();

		cache.subscribe(postSchema, 'a', onPost);
		cache.subscribeType(postSchema, onType);

		const changes: [string, () => void, Post | undefined][] = [
			['set', () => cache.set(postSchema, 'a', post), post],
			['update', () => cache.update(postSchema, 'a', (prev) => ({ ...prev, likes: 2 })), post],
			['normalize', () => cache.normalize(postSchema, createPost()), post],
			['delete', () => cache.delete(postSchema, 'a'), undefined],
			['set again', () => cache.set(postSchema, 'a', post), post],
			['deleteType', () => cache.deleteType(postSchema), undefined],
			['set once more', () => cache.set(postSchema, 'a', post), post],
			['clear', () => cache.clear(), undefined],
		];

		for (const [name, change, expected] of changes) {
			change();
			expect(onPost, name).toHaveBeenCalledExactlyOnceWith(expected);
			expect(onType, name).toHaveBeenCalledExactlyOnceWith('a', expected);
			onPost.mockClear();
			onType.mockClear();
		}
	});

	it('do not hear about other entities, unless subscribed to the type', () => {
		const cache = setup();
		const onPost = vi.fn();
		const onType = vi.fn();
		cache.subscribe(postSchema, 'a', onPost);
		cache.subscribeType(postSchema, onType);

		const other = createPost('b');
		cache.set(postSchema, 'b', other);
		cache.set(profileSchema, 'a', createProfile('alice'));

		expect(onPost).not.toHaveBeenCalled();
		expect(onType).toHaveBeenCalledExactlyOnceWith('b', other);
	});

	it('stop once unsubscribed, without affecting newer ones', () => {
		const cache = setup();
		const [before, after, onType] = [vi.fn(), vi.fn(), vi.fn()];

		const unsubscribe = cache.subscribe(postSchema, 'a', before);
		unsubscribe();
		cache.subscribe(postSchema, 'a', after);
		unsubscribe();
		cache.subscribeType(postSchema, onType)();

		cache.set(postSchema, 'a', createPost());

		expect(before).not.toHaveBeenCalled();
		expect(after).toHaveBeenCalledOnce();
		expect(onType).not.toHaveBeenCalled();
	});
});

describe('garbage collection', () => {
	afterEach(() => {
		vi.unstubAllGlobals();
	});

	it('treats collected entities as missing, and forgets them without losing their replacement', () => {
		// stands in for the garbage collector
		const collected = new Set<object>();
		const finalizers: { target: object; run: () => void }[] = [];

		vi.stubGlobal(
			'WeakRef',
			class {
				#target: object;
				constructor(target: object) {
					this.#target = target;
				}
				deref() {
					return collected.has(this.#target) ? undefined : this.#target;
				}
			},
		);
		vi.stubGlobal(
			'FinalizationRegistry',
			class {
				#cleanup: (held: unknown) => void;
				constructor(cleanup: (held: unknown) => void) {
					this.#cleanup = cleanup;
				}
				register(target: object, held: unknown) {
					finalizers.push({ target, run: () => this.#cleanup(held) });
				}
			},
		);

		const cache = setup();
		const first = createPost('a', 1);
		cache.set(postSchema, 'a', first);
		collected.add(first);

		expect(cache.get(postSchema, 'a')).toBe(undefined);
		expect(cache.has(postSchema, 'a')).toBe(false);
		expect(cache.getAll(postSchema).size).toBe(0);
		expect(cache.update(postSchema, 'a', (post) => post)).toBe(false);

		// finalizers run at some point after collection, here after it was replaced
		const second = createPost('a', 2);
		cache.set(postSchema, 'a', second);
		finalizers[0]!.run();
		expect(cache.get(postSchema, 'a')).toBe(second);

		collected.add(second);
		finalizers[1]!.run();
		expect(cache.delete(postSchema, 'a')).toBe(false);
	});
});
