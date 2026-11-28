"""openapi.yaml のスキーマに、現実的な例の値（examples）を入れる。

例が無い項目は、ドキュメント生成ツールが "string" や 2019年の日付で埋めてしまうため。
何度実行しても同じ結果になる。
"""
import sys

from ruamel.yaml import YAML

TS = "2026-11-28T10:00:00+09:00"

# (スキーマ名, プロパティ名) -> 例の値
EXAMPLES = {
    ("Timestamps", "createdAt"): TS,
    ("Timestamps", "updatedAt"): "2026-11-28T15:30:00+09:00",
    ("Tenant", "contactEmail"): "owner@salon-a.example",
    ("Tenant", "description"): "駅から徒歩3分の小さな美容室です。",
    ("TenantUpdate", "name"): "ヘアサロンA 渋谷店",
    ("TenantUpdate", "contactEmail"): "owner@salon-a.example",
    ("TenantUpdate", "description"): "駅から徒歩3分の小さな美容室です。",
    ("Staff", "userId"): "2c4a230c-5085-4924-a3e1-25fb4fc5965b",
    ("Staff", "email"): "misaki.tanaka@salon-a.example",
    ("Staff", "displayName"): "田中 美咲",
    ("Staff", "createdAt"): TS,
    ("StaffCreate", "email"): "misaki.tanaka@salon-a.example",
    ("StaffCreate", "displayName"): "田中 美咲",
    ("Menu", "description"): "シャンプーとブローを含みます。",
    ("MenuCreate", "name"): "カット",
    ("MenuCreate", "description"): "シャンプーとブローを含みます。",
    ("MenuCreate", "durationMinutes"): 60,
    ("MenuCreate", "priceJpy"): 5500,
    ("MenuUpdate", "priceJpy"): 6000,
    ("Slot", "startAt"): "2026-12-05T14:00:00+09:00",
    ("Slot", "endAt"): "2026-12-05T15:00:00+09:00",
    ("Slot", "capacity"): 2,
    ("Slot", "bookedCount"): 1,
    ("Slot", "remaining"): 1,
    ("SlotCreate", "startAt"): "2026-12-05T14:00:00+09:00",
    ("SlotCreate", "capacity"): 2,
    ("SlotUpdate", "capacity"): 3,
    ("Customer", "name"): "佐藤 健",
    ("Customer", "email"): "ken.sato@example.com",
    ("Reservation", "menuName"): "カット",
    ("Reservation", "startAt"): "2026-12-05T14:00:00+09:00",
    ("Reservation", "endAt"): "2026-12-05T15:00:00+09:00",
    ("Reservation", "note"): "前髪は短めでお願いします。",
    ("Reservation", "confirmedAt"): "2026-11-28T10:05:00+09:00",
    ("Reservation", "cancelledAt"): "2026-11-30T09:00:00+09:00",
    ("Reservation", "cancelReason"): "体調不良のため",
    ("ReservationUpdate", "note"): "前髪は短めでお願いします。",
    ("CancelRequest", "reason"): "体調不良のため",
    ("PublicShop", "name"): "ヘアサロンA",
    ("PublicShop", "description"): "駅から徒歩3分の小さな美容室です。",
    ("PublicSlot", "startAt"): "2026-12-05T14:00:00+09:00",
    ("PublicSlot", "endAt"): "2026-12-05T15:00:00+09:00",
    ("PublicSlot", "remaining"): 1,
    ("PublicReservationCreate", "note"): "前髪は短めでお願いします。",
    ("PendingReservation", "expiresAt"): "2026-11-28T10:30:00+09:00",
    ("ReservationToken", "token"): "q8Jx2mT4vN7pR1sW5yZ9bC3dF6gH0kL2",
    ("PublicReservation", "startAt"): "2026-12-05T14:00:00+09:00",
    ("PublicReservation", "endAt"): "2026-12-05T15:00:00+09:00",
    ("PublicReservation", "menuName"): "カット",
    ("PublicReservation", "shopName"): "ヘアサロンA",
    ("AdminTenant", "name"): "ヘアサロンA",
    ("AdminTenant", "timezone"): "Asia/Tokyo",
    ("AdminTenantCreate", "slug"): "salon-a",
    ("AdminTenantCreate", "name"): "ヘアサロンA",
    ("AdminTenantCreate", "plan"): "standard",
    ("AdminTenantCreate", "managerEmail"): "owner@salon-a.example",
    ("AdminTenantCreate", "managerName"): "山田 花子",
    ("Problem", "title"): "この枠は満席になりました",
    ("Problem", "status"): 409,
    ("Problem", "instance"): "c6f1e1a2-7b3d-4f5e-9a8b-0c1d2e3f4a5b",
}


def properties_of(schema):
    if "properties" in schema:
        return schema["properties"]
    for part in schema.get("allOf", []):
        if "properties" in part:
            return part["properties"]
    raise KeyError("properties が見つかりません")


def main(file):
    yaml = YAML()
    yaml.preserve_quotes = True
    yaml.width = 4096
    yaml.indent(mapping=2, sequence=4, offset=2)
    with open(file, encoding="utf-8") as f:
        spec = yaml.load(f)

    schemas = spec["components"]["schemas"]
    for (schema_name, prop), value in EXAMPLES.items():
        prop_schema = properties_of(schemas[schema_name])[prop]
        prop_schema["examples"] = [value]

    with open(file, "w", encoding="utf-8") as f:
        yaml.dump(spec, f)
    print(f"set {len(EXAMPLES)} examples")


if __name__ == "__main__":
    main(sys.argv[1])
