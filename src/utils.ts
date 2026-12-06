/**
 * Convert kebab-case name to sentence case, stripping "co-agent-" prefix.
 * Examples:
 *   "co-agent-delta"           -> "Delta"
 *   "co-agent-romeo-reviewer-1" -> "Romeo reviewer 1"
 *   "papa-3"                   -> "Papa 3"
 */
export function kebabToSentence(name: string): string {
    // Strip "co-agent-" prefix
    const stripped = name.replace(/^co-agent-/, '');

    // Split by hyphens
    const parts = stripped.split('-');

    // First word capitalized, rest lowercase (numbers unchanged)
    const first = parts[0]
        ? parts[0].charAt(0).toUpperCase() + parts[0].slice(1).toLowerCase()
        : '';
    const rest = parts.slice(1).map(p => p.toLowerCase());

    return [first, ...rest].join(' ');
}

/**
 * Increment a trailing number in a name, or append -2.
 * Examples:
 *   "agent"      -> "agent-2"
 *   "agent-1"    -> "agent-2"
 *   "agent-42"   -> "agent-43"
 *   "my-agent-3" -> "my-agent-4"
 */
export function incrementName(name: string): string {
    const match = name.match(/^(.+)-(\d+)$/);
    if (match) {
        const [, prefix, num] = match;
        return `${prefix}-${Number(num) + 1}`;
    }
    return `${name}-2`;
}
