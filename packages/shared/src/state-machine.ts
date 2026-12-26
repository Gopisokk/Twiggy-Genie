import { AGENT_STATES, type AgentState } from './constants.js';

export const ALLOWED_AGENT_TRANSITIONS: Record<AgentState, readonly AgentState[]> = {
  IDLE: [
    'UNDERSTANDING_REQUEST',
    'CLARIFYING',
    'SEARCHING',
    'CART_EDITING',
    'PREVIEW_READY',
    'TRACKING',
    'ERROR',
  ],
  UNDERSTANDING_REQUEST: [
    'CLARIFYING',
    'SEARCHING',
    'SELECTING',
    'CART_EDITING',
    'PREVIEW_READY',
    'AWAITING_CONFIRMATION',
    'AWAITING_HIGH_VALUE_APPROVAL',
    'TRACKING',
    'IDLE',
    'ERROR',
  ],
  CLARIFYING: [
    'UNDERSTANDING_REQUEST',
    'SEARCHING',
    'SELECTING',
    'CART_EDITING',
    'CLARIFYING',
    'IDLE',
    'ERROR',
  ],
  SEARCHING: [
    'UNDERSTANDING_REQUEST',
    'SELECTING',
    'CLARIFYING',
    'CART_EDITING',
    'SEARCHING',
    'IDLE',
    'ERROR',
  ],
  SELECTING: [
    'UNDERSTANDING_REQUEST',
    'CART_EDITING',
    'SEARCHING',
    'CLARIFYING',
    'PREVIEW_READY',
    'IDLE',
    'ERROR',
  ],
  CART_EDITING: [
    'UNDERSTANDING_REQUEST',
    'CART_EDITING',
    'SEARCHING',
    'SELECTING',
    'CLARIFYING',
    'PREVIEW_READY',
    'IDLE',
    'ERROR',
  ],
  PREVIEW_READY: [
    'UNDERSTANDING_REQUEST',
    'AWAITING_CONFIRMATION',
    'AWAITING_HIGH_VALUE_APPROVAL',
    'CART_EDITING',
    'SEARCHING',
    'CLARIFYING',
    'IDLE',
    'ERROR',
  ],
  AWAITING_CONFIRMATION: [
    'UNDERSTANDING_REQUEST',
    'ORDER_PLACED',
    'AWAITING_HIGH_VALUE_APPROVAL',
    'CART_EDITING',
    'CLARIFYING',
    'SEARCHING',
    'PREVIEW_READY',
    'IDLE',
    'ERROR',
  ],
  AWAITING_HIGH_VALUE_APPROVAL: [
    'UNDERSTANDING_REQUEST',
    'AWAITING_CONFIRMATION',
    'ORDER_PLACED',
    'CART_EDITING',
    'CLARIFYING',
    'IDLE',
    'ERROR',
  ],
  ORDER_PLACED: [
    'TRACKING',
    'UNDERSTANDING_REQUEST',
    'SEARCHING',
    'IDLE',
    'ERROR',
  ],
  TRACKING: [
    'TRACKING',
    'UNDERSTANDING_REQUEST',
    'SEARCHING',
    'IDLE',
    'ERROR',
  ],
  ERROR: [
    'IDLE',
    'UNDERSTANDING_REQUEST',
    'CLARIFYING',
    'SEARCHING',
    'CART_EDITING',
    'TRACKING',
  ],
};

export function isAgentState(value: string): value is AgentState {
  return (AGENT_STATES as readonly string[]).includes(value);
}

export function canTransitionAgentState(from: AgentState, to: AgentState): boolean {
  if (from === to) {
    return true;
  }
  return ALLOWED_AGENT_TRANSITIONS[from].includes(to);
}

export function assertAgentTransition(from: AgentState, to: AgentState): AgentState {
  if (!canTransitionAgentState(from, to)) {
    throw new Error(`Illegal agent state transition: ${from} -> ${to}`);
  }
  return to;
}
