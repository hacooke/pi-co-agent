/**
 * Rust-style Result type for co-agent operations.
 * Discriminated union for exhaustiveness checking and type narrowing.
 */

export type CoAgentResult<T, E = string> = { ok: true; value: T } | { ok: false; error: E };

export const ok = <T>(value: T): CoAgentResult<T, never> => ({ ok: true, value });
export const err = <E>(error: E): CoAgentResult<never, E> => ({ ok: false, error });

export function isOk<T, E>(result: CoAgentResult<T, E>): result is { ok: true; value: T } {
    return result.ok === true;
}

export function isErr<T, E>(result: CoAgentResult<T, E>): result is { ok: false; error: E } {
    return result.ok === false;
}
