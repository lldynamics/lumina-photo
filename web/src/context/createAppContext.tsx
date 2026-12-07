import { createContext, useContext } from 'react';

export function createAppContext<T>(name: string) {
  const Ctx = createContext<T | null>(null);
  function useAppContext(): T {
    const value = useContext(Ctx);
    if (!value) throw new Error(`${name} must be used inside its Provider`);
    return value;
  }
  return [Ctx, useAppContext] as const;
}
