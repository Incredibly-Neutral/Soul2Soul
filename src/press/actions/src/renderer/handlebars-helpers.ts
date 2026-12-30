import dayjs from 'dayjs';
import utc from 'dayjs/plugin/utc';
// Static locale imports: dayjs ships locale data as separate modules, so adding
// a new locale needs one import here (and its code in SUPPORTED_LOCALES).
import 'dayjs/locale/nl';

dayjs.extend(utc);

// Utility function to log objects containing posts in a manageable way
function logObjectWithPosts(label: string, data: any) {
  if (Array.isArray(data)) {
    const truncatedPosts = data.map((p) => ({
      title: p?.title,
      creationDate: p?.creationDate ?? p?.creation_date,
      stream_id: p?.stream_id?.slice(0, 20) + '...',
    }));
    console.log(label, truncatedPosts);
  } else if (data && typeof data === 'object' && data.posts && Array.isArray(data.posts)) {
    const truncatedData = {
      ...data,
      posts: data.posts.map((p) => ({
        title: p?.title,
        creationDate: p?.creationDate ?? p?.creation_date,
        stream_id: p?.stream_id?.slice(0, 20) + '...',
      })),
    };
    console.log(label, truncatedData);
  } else {
    console.log(label, data);
  }
}

/**
 * prevNext ring selection — PURE, exported for unit testing.
 *
 * CIRCULAR RING prev/next navigation, ported from the s2s-s3ntiment
 * helpers.source reference implementation. The Track-2 runtime publication-helper
 * injection path is DEAD (see brain/specs/RFC-content-transforms.md) — the Lit
 * signing enclave cannot compile source→function at render time — so `prevNext`
 * is a BUILT-IN helper so `{{prevNext collections.why position}}` works in
 * production via the statically-compiled bundle.
 *
 * Given a named collection in templateData (items carrying a `position`
 * ordering key) and the currently-rendered item's position, select the PREV
 * and NEXT items in a circular ring:
 *   ORDER  collection ascending by position
 *   PREV   = item with the greatest position strictly < current; if none, wrap
 *            to the largest position (last item)
 *   NEXT   = item with the least position strictly > current; if none, wrap to
 *            the smallest position (first item)
 * So every page always has both a prev and a next (n > 1). For n == 1, prev
 * and next are the same single item. Returns null when the collection is empty
 * or the position is not a number.
 */
export const prevNextRing = (
  collection: any,
  currentPosition: any,
): { prev: any; next: any; ordered: any[] } | null => {
  if (!Array.isArray(collection)) return null;
  const cur = Number(currentPosition);
  if (Number.isNaN(cur)) return null;
  const ordered = collection
    .filter((it) => it && it.position != null && !Number.isNaN(Number(it.position)))
    .slice()
    .sort((a, b) => Number(a.position) - Number(b.position));
  if (ordered.length === 0) return null;
  let prev: any = null;
  let next: any = null;
  for (const it of ordered) {
    const p = Number(it.position);
    if (p < cur)
      prev = it; // greatest strictly-less
    else if (p > cur && next == null) next = it; // least strictly-greater
  }
  if (prev == null) prev = ordered[ordered.length - 1]; // wrap: largest
  if (next == null) next = ordered[0]; // wrap: smallest
  return { prev, next, ordered };
};

/**
 * prevNextData — the data-returning prev/next helper, registered under the
 * `prevNext` built-in name.
 *
 * PURE, exported for unit testing. Returns an ARRAY (not an HTML string) of
 * the prev/next ring items so the engine's
 * `{{#each (prevNext collections.why position)}}` iterates them and
 * dev-authored HTML inside the loop works via `{{this.<field>}}` /
 * `{{{this.custom.summary}}}`. Semantics mirror `prevNextRing` exactly:
 *   n == 1  → [the single item]
 *   n >  1  → [prev, next] (greatest position < current, least > current,
 *            with wraparound)
 *   empty / non-array / non-numeric position → []
 * Each element is the raw ring item, exposing the same field surface the old
 * HTML-string `prevNext` block() used: id, author, slug, path, and
 * custom.summary.
 */
export const prevNextData = (collection: any, currentPosition: any): any[] => {
  const ring = prevNextRing(collection, currentPosition);
  if (!ring) return [];
  // n == 1: the single item, once
  if (ring.ordered.length === 1) return [ring.prev];
  return [ring.prev, ring.next];
};

/**
 * A post's creation instant as unix SECONDS, or null when absent or
 * unparseable. PURE, exported for unit testing.
 *
 * A published body carries `creationDate` as a DIGIT STRING of unix seconds
 * (`toBody` writes `String(p.creationDate)`), so `new Date(raw)` and
 * `Date.parse(raw)` both come back invalid. A number and an ISO date string are
 * accepted too, so a dev fixture and a published body agree. `creation_date`
 * is the retired snake_case name: no body carries it any more, and it stays
 * only as a fallback for an old injected shape.
 */
export const creationTimestamp = (post: any): number | null => {
  const raw = post?.creationDate ?? post?.creation_date;
  if (raw == null || raw === '') return null;
  if (typeof raw === 'number') {
    if (!Number.isFinite(raw)) return null;
    return raw < 1e12 ? Math.floor(raw) : Math.floor(raw / 1000);
  }
  const text = String(raw).trim();
  if (/^\d+$/.test(text)) {
    const n = Number(text);
    return n < 1e12 ? n : Math.floor(n / 1000);
  }
  const parsed = Date.parse(text);
  return Number.isNaN(parsed) ? null : Math.floor(parsed / 1000);
};

const SUPPORTED_LOCALES = new Set(['en', 'nl']);

// A bare locale code such as `en`, `nl`, `nl-NL`. Kept lowercase-initial so a
// dayjs token pattern (`MM`, `D MMM`, `YYYY-MM-DD`) is never mistaken for one.
const LOCALE_LIKE = /^[a-z]{2}(?:[-_][A-Za-z]{2})?$/;

const resolveLocale = (language?: string): string => {
  const code = String(language ?? 'en')
    .trim()
    .toLowerCase()
    .split(/[-_]/)[0];
  return SUPPORTED_LOCALES.has(code) ? code : 'en';
};

const parseDateForFormat = (date: unknown): dayjs.Dayjs | null => {
  if (date == null || date === '') return null;
  const seconds = creationTimestamp({ creationDate: date });
  if (seconds == null) return null;
  return dayjs.utc(seconds * 1000);
};

/**
 * Format a date with dayjs. PURE, exported for unit testing.
 *
 * `formatDate(date, formatOrLocale?, locale?)`:
 *   - second argument omitted or a locale-like code (`"en"`, `"nl"`) → the
 *     legacy numeric date in that locale (en `10/13/2026`, nl `13-10-2026`);
 *   - otherwise the second argument is a dayjs token pattern (`"D MMM"`,
 *     `"D MMM YYYY"`) and the optional third argument selects the locale.
 * Input accepts unix seconds (number or digit string), milliseconds and ISO
 * strings, as `creationTimestamp` does. Output is UTC so it is deterministic
 * in the enclave. Unknown locales fall back to en.
 */
export const formatDate = (
  date: string | number | null | undefined,
  formatOrLocale?: string,
  locale?: string,
): string => {
  try {
    const parsed = parseDateForFormat(date);
    if (!parsed) {
      console.error('formatDate: Invalid date:', date);
      return '';
    }
    let pattern: string | undefined;
    let requestedLocale: string | undefined;
    if (
      formatOrLocale == null ||
      formatOrLocale === '' ||
      LOCALE_LIKE.test(formatOrLocale)
    ) {
      requestedLocale = formatOrLocale || 'en';
    } else {
      pattern = formatOrLocale;
      requestedLocale = locale;
    }
    const resolved = resolveLocale(requestedLocale);
    if (!pattern) pattern = resolved === 'nl' ? 'D-M-YYYY' : 'M/D/YYYY';
    return parsed.locale(resolved).format(pattern);
  } catch (error) {
    console.error('formatDate error:', error);
    return '';
  }
};

/** Month name (long) and year, locale-aware, through the same dayjs path. */
export const formatDateAsMonthYear = (
  date: string | number | null | undefined,
  language?: string,
): string => {
  try {
    const parsed = parseDateForFormat(date);
    if (!parsed) {
      console.error('formatDate: Invalid date:', date);
      return '';
    }
    const resolved = resolveLocale(language);
    return parsed.locale(resolved).format('MMMM YYYY');
  } catch (error) {
    console.error('formatDate error:', error);
    return '';
  }
};

/** The distinct years a set of posts spans, newest first. PURE, exported. */
export const uniqueYears = (posts: any[]): string[] => {
  if (!posts || !Array.isArray(posts)) return [];
  const years: string[] = [];
  for (const post of posts) {
    const timestamp = creationTimestamp(post);
    if (timestamp == null) continue;
    const year = new Date(timestamp * 1000).getFullYear().toString();
    if (!years.includes(year)) years.push(year);
  }
  return years.sort((a, b) => parseInt(b) - parseInt(a));
};

/** The posts whose creation year is `year`, newest first. PURE, exported. */
export const filterByYear = (year: any, posts: any[]): any[] => {
  if (!posts || !Array.isArray(posts) || !year) return [];
  const wanted = String(year);
  return posts
    .map((post) => ({ post, timestamp: creationTimestamp(post) }))
    .filter(
      (entry): entry is { post: any; timestamp: number } =>
        entry.timestamp != null &&
        new Date(entry.timestamp * 1000).getFullYear().toString() === wanted,
    )
    .map((entry) => ({ ...entry.post, _timestamp: entry.timestamp }))
    .sort((a, b) => b._timestamp - a._timestamp);
};

export const helpers = [
  {
    name: 'unique_years',
    helper: uniqueYears,
  },
  {
    name: 'filter_by_year',
    helper: filterByYear,
  },
  {
    name: 'extract_images',
    helper: (input: string) => {
      if (!input) return 'x';

      let arr: string[] = input.split('<').map((item) => item.trim());

      let prevWasImage = false;

      // Remove the first and last elements from the array
      arr[0] = '';
      arr.pop();

      // Process each element of the array
      arr = arr.map((item) => {
        if (item.startsWith('img') && !prevWasImage) {
          prevWasImage = true;
          return `/section><section class='container images'><${item}`;
        } else if (!item.startsWith('img') && prevWasImage) {
          prevWasImage = false;
          return `/section><section class='small-container'><${item}`;
        } else {
          return item;
        }
      });

      // Join the array back into a string
      return arr.join('<');
    },
  },
  {
    name: 'markdown',
    helper: (content: string) => {
      return content;
    },
  },
  {
    name: 'trim_seo_desc',
    helper: (content: string) => {
      if (content) {
        return content.length <= 140 ? content : content.substring(0, 140);
      }
    },
  },
  {
    name: 'indexEqualsZero',
    helper: (index: number) => {
      return index === 0;
    },
  },
  {
    name: 'moreTag',
    helper: (content: string) => {
      content = content.replace(
        '===more',
        '<a href="#" class="more_link"><svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 30" fill="none" x="0px" y="0px"><path fill-rule="evenodd" clip-rule="evenodd" d="M5.6159 9.67991C5.79268 9.46777 6.10797 9.4391 6.3201 9.61589L12 14.3491L17.6799 9.61589C17.8921 9.4391 18.2073 9.46777 18.3841 9.67991C18.5609 9.89204 18.5322 10.2073 18.3201 10.3841L12.3201 15.3841C12.1347 15.5386 11.8653 15.5386 11.6799 15.3841L5.67992 10.3841C5.46778 10.2073 5.43912 9.89204 5.6159 9.67991Z" fill="black"/></svg><span>Lees verder ...</span></a><div class="more">',
      );
      content = content.replace('<p></p>', '');
      content = content + '</div>';
      return content;
    },
  },
  {
    name: 'relPath',
    helper: (type: string, language: string, options: any) => {
      let path = './';
      if (language == 'en') {
        path = '../';
      }
      return path;
    },
  },
  {
    name: 'backgroundify',
    helper: (content: string) => {
      if (!content) return '';

      try {
        if (typeof content !== 'string') {
          content = String(content);
        }

        content = content.replace(/<p>/g, '<p><span>');
        content = content.replace(/<\/p>/g, '</span></p>');

        return content;
      } catch (error) {
        console.error('Error in backgroundify helper:', error);
        return '';
      }
    },
  },
  {
    name: 'isUndefined',
    helper: function (value: string, options: any) {
      if (typeof value === 'undefined') {
        return options.inverse ? options.inverse(this) : '';
      } else {
        return options.fn ? options.fn(this) : '';
      }
    },
  },
  {
    name: 'or',
    helper: (first: string, second: string) => {
      return first || second;
    },
  },
  {
    name: 'ifIn',
    helper: function (elem: string, list: string[], options: any) {
      if (list.indexOf(elem) > -1) {
        return options.fn ? options.fn(this) : '';
      }
      return options.inverse ? options.inverse(this) : '';
    },
  },
  {
    name: 'unlessIn',
    helper: function (elem: string, list: string[], options: any) {
      if (list.indexOf(elem) > -1) {
        return options.inverse ? options.inverse(this) : '';
      }
      return options.fn ? options.fn(this) : '';
    },
  },
  {
    name: 'limit',
    helper: (arr: any[], limit: number) => {
      if (arr && arr.constructor === Array) {
        return arr.slice(0, limit);
      } else {
        return;
      }
    },
  },
  {
    name: 'ifMoreThan',
    helper: function (a: string, b: number, options: any) {
      if (parseInt(a) > b) {
        return options.fn ? options.fn(this) : '';
      } else {
        return options.inverse ? options.inverse(this) : '';
      }
    },
  },
  {
    name: 'stripHTML',
    helper: (content: string) => {
      if (content !== null && content !== undefined) {
        const strippedFromHtml = content.toString().replace(/(&nbsp;|<([^>]+)>)/gi, '');
        return strippedFromHtml;
      } else {
        return '';
      }
    },
  },
  {
    name: 'stripFromHashTags',
    helper: (content: string) => {
      if (content !== null && content !== undefined) {
        const strippedFromHashTags = content.replace(/^(\s*#\w+\s*)+$/gm, '');
        return strippedFromHashTags;
      } else {
        return '';
      }
    },
  },
  {
    name: 'explode',
    helper: (array: any[]) => {
      if (array && array.length > 0) {
        const mappedArray = array.map((object) => {
          return object.slug;
        });
        return mappedArray.join(' ');
      } else {
        return '';
      }
    },
  },
  {
    name: 'lowercase',
    helper: (words: string) => {
      if (words !== undefined && words !== null && typeof words !== 'object') {
        return words.toLowerCase();
      } else {
        return '';
      }
    },
  },
  {
    name: 'sluggify',
    helper: (words: string) => {
      if (words !== undefined && words !== null && typeof words !== 'object') {
        return words
          .toLowerCase()
          .replace(/[^a-zA-Z ]/g, '')
          .trim()
          .split(' ')
          .join('-');
      } else {
        return 'fout in naam';
      }
    },
  },
  {
    name: 'anchorify',
    helper: (words: string) => {
      if (words !== undefined && words !== null && typeof words !== 'object') {
        return words
          .toString()
          .replace(/(&nbsp;|<([^>]+)>)/gi, '')
          .toLowerCase()
          .replace(/[^a-zA-Z ]/g, '')
          .trim()
          .split(' ')
          .slice(0, 3)
          .join('-');
      } else {
        return 'fout-in-anchor';
      }
    },
  },
  {
    name: 'index_of',
    helper: (context: any[], index: number) => {
      return context[index];
    },
  },
  {
    name: 'formatDate',
    helper: formatDate,
  },
  {
    name: 'formatDateAsMonthYear',
    helper: formatDateAsMonthYear,
  },
  {
    name: 'log',
    helper: (data: string) => {
      return '<script>console.log(' + data + ');</script>';
      // return '<script></script>';
    },
  },
  {
    name: 'json',
    helper: (context: any) => {
      return JSON.stringify(context, null, 2);
    },
  },
  {
    name: 'concat',
    helper: (string1: string, string2: string) => {
      return string1 + string2;
    },
  },
  {
    name: 'noObject',
    helper: (content: any) => {
      return content instanceof Object ? '' : content;
    },
  },
  {
    name: 'slice',
    helper: (arr: any[], offset: number, limit?: number) => {
      if (!arr || !Array.isArray(arr)) return [];
      if (limit === undefined) return arr.slice(offset);
      return arr.slice(offset, offset + limit);
    },
  },
  {
    name: 'prevNext',
    helper: prevNextData,
  },
];
