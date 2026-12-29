/** Check decoded object keys before JSON.parse can silently discard duplicates.
 * JSON.parse remains responsible for syntax. This scan never interprets numbers. */
export function assertUniqueJsonKeys(body: string, maxDepth = 30): void {
  const stack: (Set<string> | null)[] = [];
  for (const token of body.matchAll(/"(?:[^"\\]|\\[\s\S])*"|[{}\[\]]/g)) {
    const value = token[0];
    if (value === '{') stack.push(new Set());
    else if (value === '[') stack.push(null);
    else if (value === '}' || value === ']') stack.pop();
    else if (/^\s*:/.test(body.slice(token.index! + value.length))) {
      const keys = stack.at(-1), key: unknown = JSON.parse(value);
      if (!keys || typeof key !== 'string' || keys.has(key)) throw new Error('Ambiguous JSON object');
      keys.add(key);
    }
    if (stack.length > maxDepth) throw new Error('JSON nesting limit');
  }
}
