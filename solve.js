// A faster drop-in for makefun-diff 1.0.0: run(input) returns make.fun's own patch of
// input.old into input.new, byte for byte the reference's answer, computed with a leaner
// engine. The rule it answers to (the reference's header, restated):
//
// Lines. A text is cut after every "\n" (the only separator; a "\r" is part of its line),
// and a last line with no "\n" is a line too. The empty text has no lines. Two lines are
// equal only when they are the same code units, the "\n" (or its absence) included.
//
// The edit script. The longest common prefix of the lines is kept, then the longest common
// suffix of the lines left. Between them, Myers's greedy search from the first lines: for
// d = 0, 1, 2, ... edits and each diagonal k = x - y, the furthest point a path of d edits
// reaches on k is one old line past the furthest (d-1)-point on diagonal k - 1 (a deletion)
// or one new line past the furthest (d-1)-point on diagonal k + 1 (an insertion), whichever
// lies further into the old text, and the deletion when both reach the same point; a move
// past the end of either text is no candidate, and no edge diagonal is pruned. From that
// point the path follows every run of lines equal in both as far as it goes. The first path
// to reach the ends of both texts is the script.
//
// The patch. A first line "makefun-diff/1 old=<N> new=<M> hunks=<H> deleted=<D>
// inserted=<I>", then each hunk: a line "@ <os> <ol> <ns> <nl>" (os one more than the old
// lines before the hunk, ol the old lines it covers; ns and nl the same in the new text),
// then one line per line it covers: "=" and the line if kept, "-" if deleted, "+" if
// inserted. Each run of changes lists its deletions before its insertions and shows up to
// 3 kept lines before and after it; two runs at most 6 kept lines apart share a hunk. A
// line that ends its text with no newline is written with one and followed by a line "%".
// Identical texts are the first line alone.
//
// How this engine is faster, without changing any answer: the reference threads a linked
// list of run components through every path it keeps, one or two fresh objects per point
// of the search. Here each text's lines are interned to small integers once (a line's id
// is its identity, so equality is an integer compare), the search keeps only the furthest
// old position per diagonal per edit count in typed arrays, and the winning path is then
// walked back out of those snapshots, re-taking at each step the same branch the forward
// pass took (the branch is a function of the previous level's furthest points and the
// same two candidate tests, so the walk retraces the exact path the reference's history
// describes). Nothing is cached between calls: each run() interns its own two texts.

const KEEP = 0;
const DELETE = 1;
const INSERT = 2;

const CONTEXT = 3;

/**
 * Cut a text into its lines and intern them: fills `ids` with one integer per line and
 * `strs` (shared by both texts of a call) with the line of each id. A line is its text
 * through its "\n", or the text's tail when it has none; the empty text has no lines.
 */
function tokenize(text, ids, strs, map) {
  let start = 0;
  const len = text.length;
  while (start < len) {
    const nl = text.indexOf('\n', start);
    const line = nl === -1 ? text.slice(start) : text.slice(start, nl + 1);
    let id = map.get(line);
    if (id === undefined) {
      id = strs.length;
      strs.push(line);
      map.set(line, id);
    }
    ids.push(id);
    if (nl === -1) break;
    start = nl + 1;
  }
}

/**
 * The runs of the edit script of A (n lines) into B (m lines), as [kind, count] pairs in
 * order, kinds KEEP, DELETE and INSERT: Myers's greedy search exactly as the header states,
 * over furthest-point snapshots, then a walk back over them.
 */
function editRuns(A, n, B, m) {
  // An empty side has the one script: every line of the other side inserted, or deleted.
  if (n === 0) return m === 0 ? [] : [[INSERT, m]];
  if (m === 0) return [[DELETE, n]];
  // snaps[d] holds, for the diagonals a path of d edits can reach, k in
  // [max(-d, -m), min(d, n)] with k's parity d's, at index (k - starts[d]) / 2, the furthest
  // old position (a count of old lines consumed) such a path reaches there, or -1 where no
  // path of d edits reaches. (A path's point has 0 <= x <= n and 0 <= x - k <= m, so no
  // diagonal outside that band ever holds a path; the reference stores none there either.)
  // snaps[0] is the opening run of equal lines.
  const snaps = [];
  const starts = [];
  let x = 0;
  while (x < n && x < m && A[x] === B[x]) x++;
  snaps.push(new Int32Array([x]));
  starts.push(0);
  let foundD = 0;
  let foundK = 0;
  let found = x >= n && x >= m;
  for (let d = 1; !found && d <= n + m; d++) {
    const prev = snaps[d - 1];
    const prevStart = starts[d - 1];
    const prevEnd = prevStart + 2 * (prev.length - 1);
    let kStart = Math.max(-d, -m);
    if (((kStart + d) & 1) !== 0) kStart++;
    const kEnd = Math.min(d, n);
    const cur = new Int32Array(((kEnd - kStart) >> 1) + 1);
    for (let k = kStart; k <= kEnd; k += 2) {
      // The (d - 1)-points this point extends: on k - 1 for a deletion, on k + 1 for an
      // insertion, each when it lies in the previous level's band. -1 marks a point no
      // path reached.
      const fromDel = k - 1 >= prevStart && k - 1 <= prevEnd ? prev[(k - 1 - prevStart) >> 1] : -1;
      const fromIns = k + 1 >= prevStart && k + 1 <= prevEnd ? prev[(k + 1 - prevStart) >> 1] : -1;
      // A move past either text's end is no candidate: a deletion needs an old line left
      // (fromDel < n), an insertion a new line left (the insertion's new position,
      // fromIns - 1 - k as a last-consumed index, below m).
      const canDel = fromDel !== -1 && fromDel < n;
      const canIns = fromIns !== -1 && fromIns - 1 - k < m;
      if (!canDel && !canIns) {
        cur[(k - kStart) >> 1] = -1;
        continue;
      }
      // The candidate further into the old text, and the deletion on a tie: a deletion
      // lands at fromDel (as a last-consumed index, fromDel - 1, plus the line it takes),
      // an insertion at fromIns - 1; -2 stands for no candidate.
      const byDel = canDel ? fromDel : -2;
      const byIns = canIns ? fromIns - 1 : -2;
      let nx = byDel >= byIns ? fromDel + 1 : fromIns;
      let ny = nx - k;
      while (nx < n && ny < m && A[nx] === B[ny]) {
        nx++;
        ny++;
      }
      cur[(k - kStart) >> 1] = nx;
      if (nx >= n && ny >= m) {
        foundD = d;
        foundK = k;
        found = true;
        break;
      }
    }
    snaps.push(cur);
    starts.push(kStart);
  }
  if (!found) throw new Error('makefun-diff: the search ended without reaching both ends');

  // Walk the winning path back out of the snapshots. Chronologically the script is the
  // opening run of equal lines, then per edit one deleted or inserted line and the run of
  // equal lines that follows it; the walk meets those pieces in reverse, so they are
  // pushed in the order met and read back from the end, neighbours of a kind merged.
  const pieces = [];
  let cx = snaps[foundD][(foundK - starts[foundD]) >> 1];
  let ck = foundK;
  for (let d = foundD; d >= 1; d--) {
    const prev = snaps[d - 1];
    const prevStart = starts[d - 1];
    const prevEnd = prevStart + 2 * (prev.length - 1);
    const fromDel = ck - 1 >= prevStart && ck - 1 <= prevEnd ? prev[(ck - 1 - prevStart) >> 1] : -1;
    const fromIns = ck + 1 >= prevStart && ck + 1 <= prevEnd ? prev[(ck + 1 - prevStart) >> 1] : -1;
    const canDel = fromDel !== -1 && fromDel < n;
    const canIns = fromIns !== -1 && fromIns - 1 - ck < m;
    const byDel = canDel ? fromDel : -2;
    const byIns = canIns ? fromIns - 1 : -2;
    if (byDel >= byIns) {
      pieces.push(KEEP, cx - (fromDel + 1), DELETE, 1);
      cx = fromDel;
      ck -= 1;
    } else {
      pieces.push(KEEP, cx - fromIns, INSERT, 1);
      cx = fromIns;
      ck += 1;
    }
  }
  pieces.push(KEEP, cx);
  const runs = [];
  for (let i = pieces.length - 2; i >= 0; i -= 2) {
    const kind = pieces[i];
    const count = pieces[i + 1];
    if (count === 0) continue;
    const last = runs[runs.length - 1];
    if (last !== undefined && last[0] === kind) last[1] += count;
    else runs.push([kind, count]);
  }
  return runs;
}

/** make.fun's own patch of input.old into input.new (the header at the top of this file). */
export function run(input) {
  if (input === null || typeof input !== 'object' || typeof input.old !== 'string' || typeof input.new !== 'string') {
    throw new TypeError('makefun-diff: the input is { old, new }, two strings');
  }
  const strs = [];
  const map = new Map();
  const aList = [];
  const bList = [];
  tokenize(input.old, aList, strs, map);
  tokenize(input.new, bList, strs, map);
  const n = aList.length;
  const m = bList.length;
  const A = new Uint32Array(aList);
  const B = new Uint32Array(bList);

  // The common prefix, then the common suffix of what is left.
  let prefix = 0;
  while (prefix < n && prefix < m && A[prefix] === B[prefix]) prefix++;
  let suffix = 0;
  while (suffix < n - prefix && suffix < m - prefix && A[n - 1 - suffix] === B[m - 1 - suffix]) suffix++;

  // The script's runs over the whole texts: the prefix kept, the search's runs over the
  // lines between, the suffix kept.
  const mid = editRuns(A.subarray(prefix, n - suffix), n - prefix - suffix, B.subarray(prefix, m - suffix), m - prefix - suffix);
  const runs = [];
  if (prefix > 0) runs.push([KEEP, prefix]);
  for (const r of mid) {
    const last = runs[runs.length - 1];
    if (last !== undefined && last[0] === r[0]) last[1] += r[1];
    else runs.push(r);
  }
  if (suffix > 0) {
    const last = runs[runs.length - 1];
    if (last !== undefined && last[0] === KEEP) last[1] += suffix;
    else runs.push([KEEP, suffix]);
  }

  // The change runs: each a stretch of deletions and insertions between two kept lines,
  // at old line o and new line p.
  const changes = [];
  let o = 0;
  let p = 0;
  let deleted = 0;
  let inserted = 0;
  for (const r of runs) {
    if (r[0] === KEEP) {
      o += r[1];
      p += r[1];
      continue;
    }
    let c = changes[changes.length - 1];
    if (c === undefined || c[0] + c[2] !== o || c[1] + c[3] !== p) {
      c = [o, p, 0, 0];
      changes.push(c);
    }
    if (r[0] === DELETE) {
      c[2] += r[1];
      o += r[1];
      deleted += r[1];
    } else {
      c[3] += r[1];
      p += r[1];
      inserted += r[1];
    }
  }

  // The hunks: change runs at most 2 * CONTEXT kept lines apart share one.
  const hunks = [];
  for (const c of changes) {
    const h = hunks[hunks.length - 1];
    const prev = h !== undefined ? h[h.length - 1] : undefined;
    if (prev !== undefined && c[0] - (prev[0] + prev[2]) <= 2 * CONTEXT) h.push(c);
    else hunks.push([c]);
  }

  // Each line as the patch writes it, once per distinct line: itself, or itself with a
  // newline and a "%" line when it ends its text without one.
  const bodies = new Array(strs.length);
  for (let i = 0; i < strs.length; i++) {
    const s = strs[i];
    bodies[i] = s.endsWith('\n') ? s : s + '\n%\n';
  }

  const out = [`makefun-diff/1 old=${n} new=${m} hunks=${hunks.length} deleted=${deleted} inserted=${inserted}\n`];
  for (const h of hunks) {
    const first = h[0];
    const last = h[h.length - 1];
    const oldStart = Math.max(0, first[0] - CONTEXT);
    const newStart = first[1] - (first[0] - oldStart);
    const after = Math.min(CONTEXT, n - (last[0] + last[2]));
    const oldEnd = last[0] + last[2] + after;
    const newEnd = last[1] + last[3] + after;
    out.push(`@ ${oldStart + 1} ${oldEnd - oldStart} ${newStart + 1} ${newEnd - newStart}\n`);
    let at = oldStart;
    for (const c of h) {
      for (; at < c[0]; at++) out.push('=' + bodies[A[at]]);
      for (let i = 0; i < c[2]; i++) out.push('-' + bodies[A[c[0] + i]]);
      for (let i = 0; i < c[3]; i++) out.push('+' + bodies[B[c[1] + i]]);
      at = c[0] + c[2];
    }
    for (; at < oldEnd; at++) out.push('=' + bodies[A[at]]);
  }
  return out.join('');
}
