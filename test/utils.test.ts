/**
 * Tests for string manipulation utilities.
 * Asserts the documented examples from the docstrings.
 */

import { describe, it, expect } from 'vitest';
import { kebabToSentence, incrementName } from 'pi-co-agent/utils.js';

describe('kebabToSentence', () => {
    it.each([
        ['co-agent-delta', 'Delta'],
        ['co-agent-romeo-reviewer-1', 'Romeo reviewer 1'],
        ['papa-3', 'Papa 3'],
    ])('%s -> %s', (input, expected) => {
        expect(kebabToSentence(input)).toBe(expected);
    });
});

describe('incrementName', () => {
    it.each([
        ['agent', 'agent-2'],
        ['agent-1', 'agent-2'],
        ['agent-42', 'agent-43'],
        ['my-agent-3', 'my-agent-4'],
    ])('%s -> %s', (input, expected) => {
        expect(incrementName(input)).toBe(expected);
    });
});
