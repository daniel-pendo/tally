import { useCallback, useEffect, useState } from "react";
import { getCategoriesByWorkspaceId } from "@/lib/db/repositories/categories.repo";
import type { Category } from "@/types";

export function useCategories(workspaceId: string) {
  const [categories, setCategories] = useState<Category[]>([]);
  const [isLoading, setIsLoading] = useState(true);

  const fetchCategories = useCallback(async () => {
    try {
      const cats = await getCategoriesByWorkspaceId(workspaceId);
      setCategories(cats);
    } finally {
      setIsLoading(false);
    }
  }, [workspaceId]);

  const reload = useCallback(async () => {
    setIsLoading(true);
    await fetchCategories();
  }, [fetchCategories]);

  useEffect(() => {
    void fetchCategories();
  }, [fetchCategories]);

  return { categories, isLoading, reload };
}
