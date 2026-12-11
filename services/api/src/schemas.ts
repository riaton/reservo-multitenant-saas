/**
 * リクエストの検証スキーマ。api/openapi.yaml の components.schemas と対応させる。
 * 未知の項目は受け付けない（strict）。
 */
import { z } from "zod";

export const ulid = z.string().regex(/^[0-9A-HJKMNP-TV-Z]{26}$/, "ULIDの形式で指定してください");
const zonedDateTime = z.iso.datetime({ offset: true, message: "タイムゾーン付きの日時で指定してください" });
const nonEmpty = (max: number) => z.string().trim().min(1).max(max);

const atLeastOne = <T extends z.ZodRawShape>(shape: T) =>
  z
    .object(shape)
    .strict()
    .refine((v) => Object.keys(v).length > 0, { message: "変更する項目を1つ以上指定してください" });

// --- テナント ---------------------------------------------------------------
export const TenantUpdate = atLeastOne({
  name: nonEmpty(100).optional(),
  contactEmail: z.email().optional(),
  description: z.string().max(1000).optional(),
});

// --- メニュー ---------------------------------------------------------------
const duration = z.number().int().min(5).max(480).multipleOf(5);
const price = z.number().int().min(0);

export const MenuCreate = z
  .object({
    name: nonEmpty(100),
    description: z.string().max(1000).optional(),
    durationMinutes: duration,
    priceJpy: price,
  })
  .strict();

export const MenuUpdate = atLeastOne({
  name: nonEmpty(100).optional(),
  description: z.string().max(1000).optional(),
  durationMinutes: duration.optional(),
  priceJpy: price.optional(),
  active: z.boolean().optional(),
});

export const MenuListQuery = z.object({
  includeInactive: z.enum(["true", "false"]).optional(),
  cursor: z.string().max(2048).optional(),
  limit: z.coerce.number().int().min(1).max(100).optional(),
});

// --- 予約枠 -----------------------------------------------------------------
export const SlotCreate = z
  .object({
    menuId: ulid,
    startAt: zonedDateTime,
    capacity: z.number().int().min(1).max(100),
  })
  .strict();

export const SlotUpdate = atLeastOne({
  capacity: z.number().int().min(1).max(100).optional(),
  status: z.enum(["open", "closed"]).optional(),
});

export const SlotListQuery = z.object({
  from: zonedDateTime,
  to: zonedDateTime,
  menuId: ulid.optional(),
  cursor: z.string().max(2048).optional(),
  limit: z.coerce.number().int().min(1).max(100).optional(),
});

// --- 予約 -------------------------------------------------------------------
export const ReservationStatus = z.enum(["pending", "confirmed", "cancelled"]);

export const ReservationListQuery = z.object({
  date: z.iso.date(),
  status: z
    .string()
    .transform((v) => v.split(","))
    .pipe(z.array(ReservationStatus).min(1))
    .optional(),
  cursor: z.string().max(2048).optional(),
  limit: z.coerce.number().int().min(1).max(100).optional(),
});

export const ReservationUpdate = atLeastOne({
  slotId: ulid.optional(),
  note: z.string().max(500).optional(),
});

export const CancelRequest = z
  .object({ reason: z.string().max(200).optional() })
  .strict();

// --- 公開API ----------------------------------------------------------------
const customer = z
  .object({
    name: nonEmpty(50),
    email: z.email(),
    phone: z
      .string()
      .regex(/^\+[1-9][0-9]{6,14}$/, "E.164形式（例：+819012345678）で指定してください")
      .optional(),
  })
  .strict();

export const PublicReservationCreate = z
  .object({
    slotId: ulid,
    customer,
    note: z.string().max(500).optional(),
  })
  .strict();

export const ReservationToken = z.object({ token: z.string().min(32).max(128) }).strict();

export const PublicSlotListQuery = SlotListQuery;

export const IdempotencyKey = z
  .string()
  .min(16)
  .max(64)
  .regex(/^[A-Za-z0-9_-]+$/, "英数字、ハイフン、アンダースコアで指定してください");

// --- スタッフ ---------------------------------------------------------------
export const userId = z.uuid("ユーザーIDの形式で指定してください");

export const StaffCreate = z
  .object({
    email: z.email().max(254),
    displayName: nonEmpty(50),
    role: z.enum(["manager", "staff"]).default("staff"),
  })
  .strict();

export const StaffListQuery = z.object({
  cursor: z.string().max(2048).optional(),
  limit: z.coerce.number().int().min(1).max(100).optional(),
});
