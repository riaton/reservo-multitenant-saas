import { z } from "zod";

export const ulid = z.string().regex(/^[0-9A-HJKMNP-TV-Z]{26}$/, "ULIDの形式で指定してください");
export const plan = z.enum(["free", "standard", "enterprise"]);

const timezone = z.string().refine(
  (tz) => {
    try {
      new Intl.DateTimeFormat("en", { timeZone: tz });
      return true;
    } catch {
      return false;
    }
  },
  { message: "IANAのタイムゾーン名（例：Asia/Tokyo）で指定してください" },
);

export const AdminTenantCreate = z
  .object({
    slug: z
      .string()
      .min(3)
      .max(40)
      .regex(/^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/, "英小文字、数字、ハイフンで指定してください（先頭と末尾はハイフン不可）"),
    name: z.string().trim().min(1).max(100),
    plan,
    timezone: timezone.default("Asia/Tokyo"),
    managerEmail: z.email(),
    managerName: z.string().trim().min(1).max(50),
  })
  .strict();

export const AdminTenantUpdate = z
  .object({
    status: z.enum(["active", "suspended"]).optional(),
    plan: plan.optional(),
  })
  .strict()
  .refine((v) => Object.keys(v).length > 0, { message: "変更する項目を1つ以上指定してください" });

export const AdminTenantListQuery = z.object({
  status: z.enum(["provisioning", "active", "suspended", "deleting", "deleted", "failed"]).optional(),
  cursor: z.string().max(2048).optional(),
  limit: z.coerce.number().int().min(1).max(100).optional(),
});
