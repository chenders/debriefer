/**
 * Zod request validation schemas for the debriefer server API.
 *
 * Each schema defines the shape and constraints for an API endpoint's
 * request body, providing both runtime validation and static types.
 */

import { z } from "zod"

/**
 * Schema for POST /debrief — single-subject research request.
 *
 * Only `name` is required; everything else has sensible defaults
 * or is optional so callers can start with a minimal payload.
 */
const searchHintSchema = z
  .string()
  .trim()
  .min(1, "Search hints must not be empty")
  .max(120, "Search hints must be at most 120 characters")
  .refine(
    (value) =>
      [...value].every((char) => {
        const code = char.charCodeAt(0)
        return char.length === 2 || code < 0xd800 || code > 0xdfff
      }),
    "Search hints must contain well-formed Unicode"
  )

const subjectContextSchema = z
  .object({
    searchHints: z
      .array(searchHintSchema)
      .max(8, "At most 8 search hints are supported")
      .optional(),
    companyDomain: z
      .string()
      .trim()
      .max(253)
      .refine((value) => {
        const labels = value.split(".")
        return (
          labels.length >= 2 &&
          labels.every(
            (label) =>
              label.length >= 1 &&
              label.length <= 63 &&
              /^[a-zA-Z0-9-]+$/.test(label) &&
              !label.startsWith("-") &&
              !label.endsWith("-")
          ) &&
          /^[a-zA-Z]+$/.test(labels.at(-1) ?? "")
        )
      }, "Company domain must be a hostname")
      .optional(),
  })
  .strict()

export const debriefRequestSchema = z.object({
  name: z.string().min(1, "Subject name is required"),
  categories: z.array(z.string()).optional(),
  budget: z.number().positive("Budget must be positive").optional(),
  synthesis: z.boolean().default(true),
  model: z.string().optional(),
  prompt: z.string().optional(),
  context: subjectContextSchema.optional(),
})

export type DebriefRequest = z.infer<typeof debriefRequestSchema>
