"""openapi.yaml の各オペレーションに「実行できる人」を書き込み、info に権限一覧表を作る。

x-reservo-roles を唯一の情報源とし、説明文と一覧表はそこから生成する。
何度実行しても同じ結果になる（既存の「実行できる人」行と権限一覧は置き換える）。
"""
import re
import sys

from ruamel.yaml import YAML
from ruamel.yaml.scalarstring import LiteralScalarString

METHODS = ["get", "post", "put", "patch", "delete"]
LABELS = {
    "platform-operator": "プラットフォーム運営者",
    "manager": "店舗管理者",
    "staff": "スタッフ",
    "customer": "予約客",
    "anyone": "誰でも",
}
COLUMNS = ["platform-operator", "manager", "staff", "customer"]
TOKEN_OPS = {"confirmReservation", "cancelReservationByCustomer"}
WHO_PREFIX = "**実行できる人：**"


def roles_for(path, op):
    if path.startswith("/admin"):
        return ["platform-operator"]
    if path.startswith("/public"):
        return ["anyone"]
    return list(op["x-reservo-roles"])


def who_line(op_id, roles):
    names = "、".join(LABELS[r] for r in COLUMNS if r in roles)
    if roles == ["anyone"]:
        if op_id in TOKEN_OPS:
            return f"{WHO_PREFIX} メールのトークンを持つ人なら誰でも（主な利用者は予約客）"
        return f"{WHO_PREFIX} 誰でも（ログイン不要。主な利用者は予約客）"
    if roles == ["platform-operator"]:
        note = "（IAM認証）"
    elif roles == ["manager"]:
        note = "のみ（スタッフは`403`）"
    else:
        note = ""
    return f"{WHO_PREFIX} {names}{note}"


def set_roles(op, roles):
    if "x-reservo-roles" in op:
        op["x-reservo-roles"] = roles
    else:
        pos = list(op.keys()).index("summary") + 1
        op.insert(pos, "x-reservo-roles", roles)


def set_description(op, line):
    current = str(op.get("description", ""))
    current = re.sub(rf"^{re.escape(WHO_PREFIX)}.*\n*", "", current)
    text = line + ("\n\n" + current.strip() if current.strip() else "") + "\n"
    value = LiteralScalarString(text)
    if "description" in op:
        op["description"] = value
    else:
        pos = list(op.keys()).index("summary") + 1
        op.insert(pos, "description", value)


def matrix(rows):
    header = "| メソッドとパス | 内容 | " + " | ".join(LABELS[c] for c in COLUMNS) + " |"
    sep = "| --- | --- | " + " | ".join("---" for _ in COLUMNS) + " |"
    lines = [header, sep]
    for method, path, op_id, summary, roles in rows:
        cells = []
        for c in COLUMNS:
            if c in roles or "anyone" in roles:
                cells.append("○（トークン）" if op_id in TOKEN_OPS else "○")
            else:
                cells.append("—")
        lines.append(f"| `{method.upper()} {path}` | {summary} | " + " | ".join(cells) + " |")
    return "\n".join(lines)


def main(file):
    yaml = YAML()
    yaml.preserve_quotes = True
    yaml.width = 4096
    yaml.indent(mapping=2, sequence=4, offset=2)
    with open(file, encoding="utf-8") as f:
        spec = yaml.load(f)

    rows = []
    for path, item in spec["paths"].items():
        for method in METHODS:
            if method not in item:
                continue
            op = item[method]
            roles = roles_for(path, op)
            set_roles(op, roles)
            set_description(op, who_line(op["operationId"], roles))
            rows.append((method, path, op["operationId"], op["summary"], roles))

    info_desc = str(spec["info"]["description"])
    head = info_desc.split("## 権限")[0].rstrip()
    section = (
        "## 権限\n\n"
        "各オペレーションの説明の先頭に「実行できる人」を書いています。"
        "機械可読な値は`x-reservo-roles`（`platform-operator`、`manager`、`staff`、`anyone`）です。\n\n"
        "- **プラットフォーム運営者**：Reservoの提供者。管理APIだけを使う（IAM認証）\n"
        "- **店舗管理者**（`manager`）：テナントの責任者。自テナントのすべての操作ができる\n"
        "- **スタッフ**（`staff`）：テナントの従業員。予約の確認と変更ができるが、設定やスタッフの管理はできない\n"
        "- **予約客**：ログインせずに公開APIを使う。確定と取り消しにはメールのトークンが必要\n\n"
        "公開APIは認証がないため、予約客に限らず誰でも呼び出せます（`anyone`）。"
        "プラットフォーム運営者、店舗管理者、スタッフも、一般の予約客と同じ扱いで使えます。\n\n"
        "### 権限一覧\n\n" + matrix(rows) + "\n"
    )
    spec["info"]["description"] = LiteralScalarString(head + "\n\n" + section)

    with open(file, "w", encoding="utf-8") as f:
        yaml.dump(spec, f)
    print(f"updated {len(rows)} operations")


if __name__ == "__main__":
    main(sys.argv[1])
