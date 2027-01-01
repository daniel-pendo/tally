import { useCallback, useEffect, useState } from "react";
import {
  addContribution,
  createGoal,
  deleteGoal,
  getGoalsByWorkspaceId,
  updateGoal,
} from "@/lib/db/repositories/goals.repo";
import { useDataChanged } from "@/shared/lib/data-events";
import type { Goal, GoalContribution } from "@/types";

export interface UseGoalsReturn {
  goals: Goal[];
  isLoading: boolean;
  addGoal: (goal: Omit<Goal, "id" | "contributions" | "createdAt" | "updatedAt">) => Promise<void>;
  editGoal: (goal: Goal) => Promise<void>;
  removeGoal: (id: string) => Promise<void>;
  contribute: (goalId: string, contribution: Omit<GoalContribution, "id">) => Promise<void>;
  reload: () => Promise<void>;
}

export function useGoals(workspaceId: string): UseGoalsReturn {
  const [goals, setGoals] = useState<Goal[]>([]);
  const [isLoading, setIsLoading] = useState(true);

  const fetchGoals = useCallback(async () => {
    try {
      setGoals(await getGoalsByWorkspaceId(workspaceId));
    } finally {
      setIsLoading(false);
    }
  }, [workspaceId]);

  const reload = useCallback(async () => {
    setIsLoading(true);
    await fetchGoals();
  }, [fetchGoals]);

  useEffect(() => {
    void fetchGoals();
  }, [fetchGoals]);

  useDataChanged(reload);

  const addGoal = useCallback(
    async (goal: Omit<Goal, "id" | "contributions" | "createdAt" | "updatedAt">) => {
      const now = new Date().toISOString();
      await createGoal({
        ...goal,
        id: crypto.randomUUID(),
        contributions: [],
        createdAt: now,
        updatedAt: now,
      });
      await reload();
    },
    [reload]
  );

  const editGoal = useCallback(
    async (goal: Goal) => {
      await updateGoal(goal);
      await reload();
    },
    [reload]
  );

  const removeGoal = useCallback(
    async (id: string) => {
      await deleteGoal(id);
      await reload();
    },
    [reload]
  );

  const contribute = useCallback(
    async (goalId: string, contribution: Omit<GoalContribution, "id">) => {
      const goal = (await getGoalsByWorkspaceId(workspaceId)).find((g) => g.id === goalId);
      if (!goal) return;
      const saved = goal.contributions.reduce((sum, c) => sum + c.amount, 0);
      const remaining = Math.max(goal.targetAmount - saved, 0);
      if (remaining <= 0) return;
      await addContribution(goalId, {
        ...contribution,
        amount: Math.min(contribution.amount, remaining),
        id: crypto.randomUUID(),
      });
      await reload();
    },
    [reload, workspaceId]
  );

  return { goals, isLoading, addGoal, editGoal, removeGoal, contribute, reload };
}
