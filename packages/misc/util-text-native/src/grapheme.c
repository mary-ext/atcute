/**
 * self-contained UAX #29 grapheme cluster counter for NAPI.
 * minimized DFA and compact UTF-16 lookup tables generated from Unicode 17.0.0 UCD.
 */

#include "napi_utils.h"
#include "unicode/grapheme-table.h"
#include <node_api.h>
#include <stdbool.h>
#include <stdint.h>
#include <stdlib.h>

#if defined(__SSE2__)
#include <emmintrin.h>
#elif defined(__aarch64__)
#include <arm_neon.h>
#endif

#define STACK_BUF_MAX 4096

// #region helpers

#ifdef __has_builtin
#if __has_builtin(__builtin_expect)
#define likely(expr)   __builtin_expect(!!(expr), 1)
#define unlikely(expr) __builtin_expect(!!(expr), 0)
#else
#define likely(expr)   (expr)
#define unlikely(expr) (expr)
#endif
#else
#define likely(expr)   (expr)
#define unlikely(expr) (expr)
#endif

/** looks up the break property of a BMP code unit (returns PROP_SURROGATE for 0xD800..0xDFFF) */
static inline uint32_t bmp_prop(uint32_t cu) {
	return bmp_minor[bmp_major[cu >> 6] + (cu & 63u)];
}

/** looks up the break property of a valid surrogate pair directly without decoding the scalar value */
static inline uint32_t astral_prop(uint32_t hi, uint32_t lo) {
	uint32_t s1 = astral_s1[hi & 0x3FFu];
	uint32_t s2 = astral_s2[(s1 << 5) + ((lo >> 5) & 31u)];
	return astral_s3[(s2 << 5) + (lo & 31u)];
}

#if defined(__SSE2__)
/** returns 0xFFFF per u16 lane where lo <= v <= hi, else 0x0000 (requires hi - lo < 0xFFFE) */
static inline __m128i sse2_in_range_u16(__m128i v, uint16_t lo, uint16_t hi) {
	const __m128i shift = _mm_set1_epi16((short)(uint16_t)(0x8000u - lo));
	const __m128i limit = _mm_set1_epi16((short)(uint16_t)(0x8000u + (hi - lo) + 1u));
	return _mm_cmpgt_epi16(limit, _mm_add_epi16(v, shift));
}
#elif defined(__aarch64__)
/** returns 0xFFFF per u16 lane where lo <= v <= hi, else 0x0000 */
static inline uint16x8_t neon_in_range_u16(uint16x8_t v, uint16_t lo, uint16_t hi) {
	return vcleq_u16(vsubq_u16(v, vdupq_n_u16(lo)), vdupq_n_u16((uint16_t)(hi - lo)));
}
#endif

/**
 * scans the longest prefix of ASCII / Latin-1 / Latin Extended-A & B code units (<= 0x02FF)
 * containing no CR (0x0D). every code unit in such a run is its own grapheme cluster.
 */
static inline int scan_latin_no_cr(const char16_t *str, int len) {
	int i = 0;

#if defined(__SSE2__)
	const __m128i max_cu = _mm_set1_epi16(0x02FF);
	const __m128i cr_vec = _mm_set1_epi16(0x000D);
	const __m128i zero = _mm_setzero_si128();

	while (i + 8 <= len) {
		__m128i v = _mm_loadu_si128((const __m128i *)(str + i));
		__m128i bad = _mm_or_si128(_mm_subs_epu16(v, max_cu), _mm_cmpeq_epi16(v, cr_vec));
		int mask = _mm_movemask_epi8(_mm_cmpeq_epi8(bad, zero));
		if (mask != 0xFFFF) {
			uint32_t bad_bytes = (uint32_t)(~mask & 0xFFFF);
			return i + (__builtin_ctz(bad_bytes) >> 1);
		}
		i += 8;
	}
#elif defined(__aarch64__)
	const uint16x8_t max_cu = vdupq_n_u16(0x02FF);
	const uint16x8_t cr_vec = vdupq_n_u16(0x000D);

	while (i + 8 <= len) {
		uint16x8_t v = vld1q_u16((const uint16_t *)(str + i));
		uint16x8_t ok = vbicq_u16(vcleq_u16(v, max_cu), vceqq_u16(v, cr_vec));
		uint64_t mask = vget_lane_u64(vreinterpret_u64_u8(vmovn_u16(ok)), 0);
		if (mask != ~0ULL) {
			return i + (__builtin_ctzll(~mask) >> 3);
		}
		i += 8;
	}
#else
	while (i + 4 <= len) {
		uint16_t a = str[i], b = str[i + 1], c = str[i + 2], d = str[i + 3];
		if (((a | b | c | d) > 0x02FFu) || a == 0x0Du || b == 0x0Du || c == 0x0Du || d == 0x0Du) {
			break;
		}
		i += 4;
	}
#endif

	while (i < len && str[i] <= 0x02FFu && str[i] != 0x0Du) {
		i++;
	}

	return i;
}

#if defined(__SSE2__) || defined(__aarch64__)
/**
 * vectorized scan across mixed Latin (0x0000..0x02FF \ {CR}), CJK / Hiragana / Katakana
 * (0x3000..0xA66E \ {0x302A..0x302F, 0x3099..0x309A}), and precomposed Hangul (0xAC00..0xD7A3).
 * all ranges are exhaustively verified by generate.js to only contain safe-breaking properties.
 */
static inline int scan_cjk_hangul_latin(const char16_t *str, int len) {
	int i = 0;

#if defined(__SSE2__)
	const __m128i cr_vec = _mm_set1_epi16(0x000D);

	while (i + 8 <= len) {
		__m128i v = _mm_loadu_si128((const __m128i *)(str + i));

		__m128i is_latin = _mm_andnot_si128(_mm_cmpeq_epi16(v, cr_vec), sse2_in_range_u16(v, 0x0000, 0x02FF));
		__m128i is_cjk = sse2_in_range_u16(v, 0x3000, 0xA66E);
		__m128i bad_cjk = _mm_or_si128(
			sse2_in_range_u16(v, 0x302A, 0x302F),
			sse2_in_range_u16(v, 0x3099, 0x309A)
		);
		is_cjk = _mm_andnot_si128(bad_cjk, is_cjk);
		__m128i is_hangul = sse2_in_range_u16(v, 0xAC00, 0xD7A3);

		__m128i ok = _mm_or_si128(_mm_or_si128(is_latin, is_cjk), is_hangul);
		int mask = _mm_movemask_epi8(ok);
		if (mask != 0xFFFF) {
			uint32_t bad_bytes = (uint32_t)(~mask & 0xFFFF);
			return i + (__builtin_ctz(bad_bytes) >> 1);
		}
		i += 8;
	}
#elif defined(__aarch64__)
	const uint16x8_t max_latin = vdupq_n_u16(0x02FF);
	const uint16x8_t cr_vec = vdupq_n_u16(0x000D);

	while (i + 8 <= len) {
		uint16x8_t v = vld1q_u16((const uint16_t *)(str + i));

		uint16x8_t is_latin = vbicq_u16(vcleq_u16(v, max_latin), vceqq_u16(v, cr_vec));
		uint16x8_t is_cjk = neon_in_range_u16(v, 0x3000, 0xA66E);
		uint16x8_t bad_cjk = vorrq_u16(
			neon_in_range_u16(v, 0x302A, 0x302F),
			neon_in_range_u16(v, 0x3099, 0x309A)
		);
		is_cjk = vbicq_u16(is_cjk, bad_cjk);
		uint16x8_t is_hangul = neon_in_range_u16(v, 0xAC00, 0xD7A3);

		uint16x8_t ok = vorrq_u16(vorrq_u16(is_latin, is_cjk), is_hangul);
		uint64_t mask = vget_lane_u64(vreinterpret_u64_u8(vmovn_u16(ok)), 0);
		if (mask != ~0ULL) {
			return i + (__builtin_ctzll(~mask) >> 3);
		}
		i += 8;
	}
#endif

	return i;
}
#endif

// #endregion

// #region grapheme counter

/** resolves the DFA state after a Latin (<= 0x02FF, != CR) char, avoiding table lookups on printable ASCII */
static inline uint32_t latin_end_state(uint32_t cu) {
	if (likely(cu >= 0x20u && cu <= 0x7Eu)) {
		return DFA_OTHER_STATE;
	}
	return grapheme_dfa[bmp_prop(cu)] & 0xFEu;
}

static int grapheme_count_impl(const char16_t *str, int len, int max_len) {
	if (len == 0) {
		return 0;
	}

	uint32_t state = DFA_SOT_STATE;
	int count = 0;
	int i = 0;

	while (i < len) {
		uint32_t cu = str[i];
		uint32_t prop;

		// handle surrogates before BMP fast paths to skip redundant BMP table loads on astral emojis
		if (unlikely((cu & 0xF800u) == 0xD800u)) {
			if (cu <= 0xDBFFu && i + 1 < len && (str[i + 1] & 0xFC00u) == 0xDC00u) {
				prop = astral_prop(cu, str[i + 1]);
				i += 2;
			} else {
				// lone surrogate maps to U+FFFD (OTHER = 0)
				prop = 0;
				i++;
			}

			uint8_t entry = grapheme_dfa[state + prop];
			count += entry & 1u;
			state = entry & 0xFEu;

			if (max_len >= 0 && count > max_len) {
				return count;
			}
			continue;
		}

		if (likely(state < DFA_SAFE_STATE_LIMIT)) {
			// fast path 1: vectorized Latin (0x0000..0x02FF minus CR) run.
			// every state < DFA_SAFE_STATE_LIMIT unconditionally breaks before all non-CR chars in this
			// range (including U+00A9/U+00AE Extended_Pictographic and U+000A LF), and adjacent chars
			// never join, so the run length adds directly to the grapheme count.
			if (cu <= 0x02FFu && cu != 0x0Du) {
				int rem = len - i;
				if (max_len >= 0 && max_len - count < rem) {
					rem = max_len - count + 1;
				}

				if (rem >= 2 && str[i + 1] <= 0x02FFu && str[i + 1] != 0x0Du) {
					int run = scan_latin_no_cr(str + i, rem);
					count += run;
					i += run;
					if (i == len || (max_len >= 0 && count > max_len)) {
						return count;
					}
					state = latin_end_state(str[i - 1]);
				} else {
					// isolated single Latin char (e.g. spaces between emojis): avoid SIMD setup
					count++;
					i++;
					if (i == len || (max_len >= 0 && count > max_len)) {
						return count;
					}
					state = latin_end_state(cu);
				}
				continue;
			}

			// fast path 2: runs of simple properties (OTHER, HANGUL_LV, HANGUL_LVT, CONTROL). hinted as
			// unlikely to lay it out away from the DFA step, which is entered far more often than a run is
			// started; otherwise emoji-heavy text is ~50% slower on arm64.
			prop = bmp_prop(cu);
			if (unlikely(prop <= 3u)) {
				// marks often follow every letter or two in Indic, Thai, or decomposed text, so only set up a
				// scan when the next unit is simple too. PROP_SURROGATE (> 3) also fails this check.
				if (i + 1 < len && bmp_prop(str[i + 1]) <= 3u) {
					int rem = len - i;
					if (max_len >= 0 && max_len - count < rem) {
						rem = max_len - count + 1;
					}

#if defined(__SSE2__) || defined(__aarch64__)
					// vectorized CJK / Hiragana / Katakana / Hangul (+ mixed Latin) run without table lookups
					if (cu >= 0x3000u && cu <= 0xD7A3u && rem >= 8) {
						int run = scan_cjk_hangul_latin(str + i, rem);
						if (run > 0) {
							count += run;
							i += run;
							if (i == len || (max_len >= 0 && count > max_len)) {
								return count;
							}
							state = grapheme_dfa[bmp_prop(str[i - 1])] & 0xFEu;
							continue;
						}
					}
#endif

					// 4-wide parallel table lookups. breaks the L1 load-to-use serial dependency chain on
					// `state` across Cyrillic, Greek, CJK tails, etc.
					int limit = i + rem;
					count++;
					i++;
					while (i + 4 <= limit) {
						uint32_t p0 = bmp_prop(str[i]);
						uint32_t p1 = bmp_prop(str[i + 1]);
						uint32_t p2 = bmp_prop(str[i + 2]);
						uint32_t p3 = bmp_prop(str[i + 3]);
						if (unlikely((p0 | p1 | p2 | p3) > 3u)) {
							break;
						}
						prop = p3;
						count += 4;
						i += 4;
					}
				} else {
					count++;
					i++;
				}

				if (i == len || (max_len >= 0 && count > max_len)) {
					return count;
				}
				state = grapheme_dfa[prop] & 0xFEu;
				continue;
			}
		} else {
			prop = bmp_prop(cu);
		}

		// general branchless UAX #29 DFA step for BMP code units (surrogates handled above)
		i++;

		uint8_t entry = grapheme_dfa[state + prop];
		count += entry & 1u;
		state = entry & 0xFEu;

		if (max_len >= 0 && count > max_len) {
			return count;
		}
	}

	return count;
}

// #endregion

// #region NAPI exports

/**
 * loads a JS string as UTF-16 into the caller's stack buffer, falling back to a heap allocation only
 * when the string overflows it. this copies in a single NAPI call for the common (short) case rather
 * than the usual query-length-then-copy pair. on return *out_buf points at the data and must be freed
 * iff it differs from stack_buf.
 */
static napi_status load_string_utf16(napi_env env, napi_value value, char16_t *stack_buf, char16_t **out_buf, size_t *out_len) {
	size_t len;
	NAPI_CHECKED(napi_get_value_string_utf16(env, value, stack_buf, STACK_BUF_MAX, &len));

	// a full buffer means the string may have been truncated; re-query its exact length to be sure
	if (len == STACK_BUF_MAX - 1) {
		size_t full_len;
		NAPI_CHECKED(napi_get_value_string_utf16(env, value, NULL, 0, &full_len));
		if (full_len >= STACK_BUF_MAX) {
			char16_t *heap = (char16_t *)malloc((full_len + 1) * sizeof(char16_t));
			NAPI_CHECKED_ALLOC(env, heap);

			NAPI_CHECKED_CLEANUP(napi_get_value_string_utf16(env, value, heap, full_len + 1, &full_len), {
				free(heap);
			});

			*out_buf = heap;
			*out_len = full_len;
			return napi_ok;
		}
	}

	*out_buf = stack_buf;
	*out_len = len;
	return napi_ok;
}

static napi_value napi_get_grapheme_length(napi_env env, napi_callback_info info) {
	NAPI_GET_ARGS(env, info, 1);

	char16_t stack_buf[STACK_BUF_MAX];
	char16_t *buf;
	size_t utf16_len;
	NAPI_CALL_TYPE_ERROR_ON_STATUS(
		env,
		load_string_utf16(env, argv[0], stack_buf, &buf, &utf16_len),
		napi_string_expected,
		ERR_INVALID_ARG,
		"invalid argument: expected string"
	);

	int result_count = grapheme_count_impl(buf, (int)utf16_len, -1);

	if (buf != stack_buf) {
		free(buf);
	}

	napi_value result;
	NAPI_CALL(env, napi_create_int32(env, result_count, &result));
	return result;
}

static napi_value napi_is_grapheme_length_in_range(napi_env env, napi_callback_info info) {
	NAPI_GET_ARGS(env, info, 3);

	int32_t min_len, max_len;
	NAPI_CALL_TYPE_ERROR_ON_STATUS(
		env,
		napi_get_value_int32(env, argv[1], &min_len),
		napi_number_expected,
		ERR_INVALID_ARG,
		"invalid 2nd argument: expected number"
	);
	NAPI_CALL_TYPE_ERROR_ON_STATUS(
		env,
		napi_get_value_int32(env, argv[2], &max_len),
		napi_number_expected,
		ERR_INVALID_ARG,
		"invalid 3rd argument: expected number"
	);

	// size the initial copy to a bounded prefix proportional to max_len so overflowing strings can be
	// rejected without copying the tail across NAPI. a prefix that doesn't settle the result has to be
	// copied and counted again, so leave room for emoji sequences at several units per grapheme.
	size_t first_cap = STACK_BUF_MAX;
	if (max_len >= 0 && max_len < STACK_BUF_MAX) {
		size_t est = (size_t)max_len * 4 + 64;
		if (est < first_cap) {
			first_cap = est;
		}
	}

	char16_t stack_buf[STACK_BUF_MAX];
	char16_t *buf = stack_buf;
	size_t utf16_len;

	if (max_len < 0) {
		// still validate argv[0] is a string before returning false
		NAPI_CALL_TYPE_ERROR_ON_STATUS(
			env,
			napi_get_value_string_utf16(env, argv[0], NULL, 0, &utf16_len),
			napi_string_expected,
			ERR_INVALID_ARG,
			"invalid 1st argument: expected string"
		);

		napi_value r;
		NAPI_CALL(env, napi_get_boolean(env, false, &r));
		return r;
	}

	NAPI_CALL_TYPE_ERROR_ON_STATUS(
		env,
		napi_get_value_string_utf16(env, argv[0], stack_buf, first_cap, &utf16_len),
		napi_string_expected,
		ERR_INVALID_ARG,
		"invalid 1st argument: expected string"
	);

	// a full prefix buffer means the string may have been truncated. grapheme count is monotonic with
	// codepoint-aligned prefixes, so if the prefix alone already exceeds max_len we can reject without
	// querying or copying the rest of the string.
	if (utf16_len == first_cap - 1) {
		int prefix_len = (int)utf16_len;
		// drop a trailing high surrogate so a surrogate pair split at the boundary can't over-count
		if (prefix_len > 0 && stack_buf[prefix_len - 1] >= 0xD800u && stack_buf[prefix_len - 1] <= 0xDBFFu) {
			prefix_len--;
		}
		if (grapheme_count_impl(stack_buf, prefix_len, max_len) > max_len) {
			napi_value r;
			NAPI_CALL(env, napi_get_boolean(env, false, &r));
			return r;
		}

		size_t full_len;
		NAPI_CALL(env, napi_get_value_string_utf16(env, argv[0], NULL, 0, &full_len));
		if (full_len >= first_cap) {
			if (full_len < STACK_BUF_MAX) {
				NAPI_CALL(env, napi_get_value_string_utf16(env, argv[0], stack_buf, full_len + 1, &full_len));
			} else {
				buf = (char16_t *)malloc((full_len + 1) * sizeof(char16_t));
				NAPI_CHECK_ALLOC(env, buf);

				NAPI_CALL_CLEANUP(env, napi_get_value_string_utf16(env, argv[0], buf, full_len + 1, &full_len), {
					free(buf);
				});
			}
			utf16_len = full_len;
		}
	}

	bool in_range;
	if ((int32_t)utf16_len < min_len) {
		in_range = false;
	} else if (min_len <= 1 && (int32_t)utf16_len <= max_len) {
		in_range = true;
	} else {
		int count = grapheme_count_impl(buf, (int)utf16_len, max_len);
		in_range = count <= max_len && count >= min_len;
	}

	if (buf != stack_buf) {
		free(buf);
	}

	napi_value r;
	NAPI_CALL(env, napi_get_boolean(env, in_range, &r));
	return r;
}

static napi_value init(napi_env env, napi_value exports) {
	napi_property_descriptor descs[] = {
		{ "getGraphemeLength", NULL, napi_get_grapheme_length, NULL, NULL, NULL, napi_default, NULL },
		{ "isGraphemeLengthInRange", NULL, napi_is_grapheme_length_in_range, NULL, NULL, NULL, napi_default, NULL },
	};
	napi_define_properties(env, exports, 2, descs);
	return exports;
}

NAPI_MODULE(NODE_GYP_MODULE_NAME, init)

// #endregion
