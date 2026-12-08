import { createContext } from 'react';

export const AgentNavigation = createContext<((stepId: string, trigger?: HTMLButtonElement) => void) | null>(null);
