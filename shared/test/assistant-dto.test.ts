import { describe, expect, it } from 'vitest';
import {
  ASSISTANT_ANSWER_MAX,
  ASSISTANT_MESSAGE_MAX,
  ASSISTANT_SCOPE_MAX,
  AssistantRequest,
  AssistantResponse,
} from '../src/index.js';

const NODE_A = 'n-0000000000000a01';
const NODE_B = 'n-0000000000000b02';

describe('AssistantRequest', () => {
  it('accepts a question with an optional node scope', () => {
    expect(AssistantRequest.safeParse({ message: 'How warm is it?' }).success).toBe(true);
    expect(AssistantRequest.safeParse({ message: 'Line one\nline two', nodeIds: [NODE_A, NODE_B] }).success).toBe(true);
  });

  it('rejects unknown fields, blank or oversized text and control characters', () => {
    expect(AssistantRequest.safeParse({ message: 'hi', tools: [] }).success).toBe(false);
    expect(AssistantRequest.safeParse({ message: '   ' }).success).toBe(false);
    expect(AssistantRequest.safeParse({ message: '' }).success).toBe(false);
    expect(AssistantRequest.safeParse({ message: 'x'.repeat(ASSISTANT_MESSAGE_MAX + 1) }).success).toBe(false);
    expect(AssistantRequest.safeParse({ message: 'bell\u0007' }).success).toBe(false);
    expect(AssistantRequest.safeParse({ message: 'rtl\u202Eoverride' }).success).toBe(false);
  });

  it('bounds and de-duplicates the node scope', () => {
    expect(AssistantRequest.safeParse({ message: 'hi', nodeIds: [] }).success).toBe(false);
    expect(AssistantRequest.safeParse({ message: 'hi', nodeIds: [NODE_A, NODE_A] }).success).toBe(false);
    const many = Array.from({ length: ASSISTANT_SCOPE_MAX + 1 }, (_u, i) => `n-${i.toString(16).padStart(16, '0')}`);
    expect(AssistantRequest.safeParse({ message: 'hi', nodeIds: many }).success).toBe(false);
    expect(AssistantRequest.safeParse({ message: 'hi', nodeIds: ['n-../../x'] }).success).toBe(false);
  });
});

describe('AssistantResponse', () => {
  const good = {
    answer: 'Fermenter A (n-0000000000000a01) reads 19.5 degC.',
    dataSufficient: true,
    citations: [
      {
        nodeId: NODE_A,
        displayName: 'Fermenter A',
        ts: '2026-11-30T10:00:00.000Z',
        fields: ['latest'],
        values: [{ name: 'temperature (ch0)', value: '19.5 degC' }],
      },
    ],
    model: 'example-model',
  };

  it('accepts a well-formed answer', () => {
    expect(AssistantResponse.safeParse(good).success).toBe(true);
  });

  it('rejects unknown fields, unknown citation fields and oversized answers', () => {
    expect(AssistantResponse.safeParse({ ...good, html: '<b>x</b>' }).success).toBe(false);
    const badField = structuredClone(good);
    (badField.citations[0] as { fields: string[] }).fields = ['setOutput'];
    expect(AssistantResponse.safeParse(badField).success).toBe(false);
    expect(AssistantResponse.safeParse({ ...good, answer: 'x'.repeat(ASSISTANT_ANSWER_MAX + 1) }).success).toBe(false);
  });
});
