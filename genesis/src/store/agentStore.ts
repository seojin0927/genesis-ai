import { create } from 'zustand';

type Updater<T> = T | ((prev: T) => T);

interface AgentState {
  prompt: string;
  isRunning: boolean;
  status: string;
  autoApprove: boolean;
  
  setPrompt: (prompt: string) => void;
  setIsRunning: (isRunning: boolean) => void;
  setStatus: (status: Updater<string>) => void;
  setAutoApprove: (autoApprove: boolean) => void;
}

export const useAgentStore = create<AgentState>((set) => ({
  prompt: "",
  isRunning: false,
  status: "",
  autoApprove: false,
  
  setPrompt: (prompt) => set({ prompt }),
  setIsRunning: (isRunning) => set({ isRunning }),
  setStatus: (status) => set((state) => ({ status: typeof status === 'function' ? status(state.status) : status })),
  setAutoApprove: (autoApprove) => set({ autoApprove }),
}));
