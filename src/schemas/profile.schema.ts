import { z } from "zod";

/** Digits with spaces, dots, dashes, brackets and a leading +; 7 to 15 digits, the most a phone number has. */
export const phoneSchema = z
  .string()
  .trim()
  .max(32, "Use at most 32 characters")
  .refine((value) => value === "" || /^\+?[\d\s().-]+$/.test(value), "Use digits, spaces, dashes, brackets and a leading +")
  .refine((value) => {
    if (value === "") return true;
    const digits = value.replace(/\D/g, "").length;
    return digits >= 7 && digits <= 15;
  }, "Enter a phone number with 7 to 15 digits");

/**
 * What a user may change about their own account. Every field is optional;
 * email and the join date are not here, so they cannot be changed.
 */
export const profileUpdateSchema = z
  .object({
    full_name: z.string().trim().min(1, "Enter your name").max(120, "Use at most 120 characters"),
    company_name: z.string().trim().max(120, "Use at most 120 characters"),
    phone: phoneSchema,
    address: z.string().trim().max(300, "Use at most 300 characters"),
    lat: z.number().min(-90).max(90).nullable(),
    lng: z.number().min(-180).max(180).nullable(),
    /** A photo uploaded with an avatar ticket, or '' to remove the photo. */
    avatar_url: z.string().trim().max(500),
  })
  .partial()
  .strict()
  .refine((value) => (value.lat === undefined) === (value.lng === undefined) && (value.lat === null) === (value.lng === null), {
    message: "Send both coordinates, or neither",
    path: ["lat"],
  });

export type ProfileUpdate = z.infer<typeof profileUpdateSchema>;
