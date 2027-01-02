import { z } from "zod";

const AMOUNT_MESSAGE = "Amount must be greater than 0";

/**
 * Accepts comma or dot as the decimal separator ("12,50", "12.50",
 * "1.234,56", "1,234.56") and normalizes to a number before validation.
 * Values with more than two decimal places (e.g. "12.505") become NaN so
 * they fail validation with the standard amount message.
 *
 * Used as react-hook-form's `setValueAs` on the amount field; non-string
 * values pass through untouched.
 */
export function normalizeAmount(value: unknown): unknown {
  if (typeof value !== "string") return value;
  const s = value.trim();
  if (!s) return value;
  const sepIdx = Math.max(s.lastIndexOf(","), s.lastIndexOf("."));
  let normalized = s;
  if (sepIdx !== -1) {
    normalized =
      s.slice(0, sepIdx).replace(/[.,]/g, "") + "." + s.slice(sepIdx + 1).replace(/[.,]/g, "");
  }
  if (!/^\d+(\.\d+)?$/.test(normalized)) return Number.NaN;
  const parsed = Number(normalized);
  if (Math.round(parsed * 100) !== parsed * 100) return Number.NaN;
  return parsed;
}

export const transactionSchema = z.object({
  type: z.enum(["income", "expense"]),
  amount: z.number({ message: AMOUNT_MESSAGE }).positive(AMOUNT_MESSAGE),
  categoryId: z.string().min(1, "Category is required"),
  description: z.string().min(1, "Description is required").max(100, "Description must be at most 100 characters"),
  date: z.string().min(1, "Date is required"),
  isRecurring: z.boolean(),
  notes: z
    .string()
    .max(500, "Notes must be at most 500 characters")
    // A whitespace-only note is treated as absent so no empty note chip
    // renders in the transaction list.
    .transform((notes) => notes.trim()),
});

export type TransactionFormValues = z.infer<typeof transactionSchema>;
