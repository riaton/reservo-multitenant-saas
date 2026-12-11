import { useMutation, useQueryClient } from "@tanstack/react-query";
import { type FormEvent, useState } from "react";
import { useUser } from "../auth/AuthProvider";
import { errorMessage, ifMatch, mergePatch, tenantApi, unwrap } from "../api/client";
import { formatYen } from "../lib/time";
import { Badge, Button, Dialog, Empty, Field, Loading, Notice, PageHeader } from "../ui/ui";
import { conflictMessage } from "./ReservationsPage";
import { keys, type Menu, useMenus } from "./queries";

export function MenusPage() {
  const user = useUser();
  const canEdit = user.role === "manager";
  const menus = useMenus();
  const [editing, setEditing] = useState<Menu | "new" | undefined>();
  const items = [...(menus.data?.items ?? [])].sort((a, b) => Number(b.active) - Number(a.active));

  return (
    <>
      <PageHeader
        title="メニュー"
        lead="予約ページに並ぶメニューです。所要時間は、予約枠の長さになります。"
        actions={
          canEdit ? (
            <Button variant="primary" onClick={() => setEditing("new")}>
              メニューを追加
            </Button>
          ) : undefined
        }
      />
      {menus.isPending ? <Loading /> : null}
      {menus.isError ? <Notice>{errorMessage(menus.error)}</Notice> : null}
      {menus.data && items.length === 0 ? (
        <Empty title="メニューがまだありません">{canEdit ? "「メニューを追加」から登録してください。" : "店舗管理者が登録すると、ここに表示されます。"}</Empty>
      ) : null}
      {items.length > 0 ? (
        <div className="table-wrap">
          <table className="table">
            <thead>
              <tr>
                <th scope="col">メニュー</th>
                <th scope="col" className="num">
                  所要時間
                </th>
                <th scope="col" className="num">
                  料金
                </th>
                <th scope="col">予約ページ</th>
                {canEdit ? (
                  <th scope="col">
                    <span className="visually-hidden">操作</span>
                  </th>
                ) : null}
              </tr>
            </thead>
            <tbody>
              {items.map((menu) => (
                <tr key={menu.menuId} className={menu.active ? undefined : "row-muted"}>
                  <td>
                    <span className="cell-title">{menu.name}</span>
                    {menu.description ? <span className="cell-sub">{menu.description}</span> : null}
                  </td>
                  <td className="num">{menu.durationMinutes}分</td>
                  <td className="num">{formatYen(menu.priceJpy)}</td>
                  <td>{menu.active ? <Badge tone="good">掲載中</Badge> : <Badge>非掲載</Badge>}</td>
                  {canEdit ? (
                    <td className="actions">
                      <Button variant="ghost" onClick={() => setEditing(menu)}>
                        編集
                      </Button>
                    </td>
                  ) : null}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      ) : null}
      {editing ? (
        <MenuDialog key={editing === "new" ? "new" : editing.menuId} menu={editing === "new" ? undefined : editing} onClose={() => setEditing(undefined)} />
      ) : null}
    </>
  );
}

function MenuDialog({ menu, onClose }: { menu: Menu | undefined; onClose: () => void }) {
  const queryClient = useQueryClient();
  const [name, setName] = useState(menu?.name ?? "");
  const [description, setDescription] = useState(menu?.description ?? "");
  const [durationMinutes, setDuration] = useState(menu?.durationMinutes ?? 60);
  const [priceJpy, setPrice] = useState(menu?.priceJpy ?? 0);
  const [active, setActive] = useState(menu?.active ?? true);

  const save = useMutation({
    mutationFn: () => {
      const text = description.trim();
      const body = { name: name.trim(), durationMinutes, priceJpy };
      return menu
        ? unwrap(
            tenantApi.PATCH("/v1/menus/{menuId}", {
              params: { path: { menuId: menu.menuId }, header: ifMatch(menu.version) },
              headers: mergePatch,
              body: { ...body, description: text, active },
            }),
          )
        : unwrap(tenantApi.POST("/v1/menus", { body: text ? { ...body, description: text } : body }));
    },
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: keys.menus });
      onClose();
    },
  });

  function submit(event: FormEvent) {
    event.preventDefault();
    save.mutate();
  }

  return (
    <Dialog
      open
      title={menu ? "メニューを編集" : "メニューを追加"}
      onClose={onClose}
      footer={
        <>
          <Button variant="ghost" onClick={onClose}>
            やめる
          </Button>
          <Button type="submit" form="menu-form" variant="primary" busy={save.isPending}>
            保存
          </Button>
        </>
      }
    >
      {save.error ? <Notice>{conflictMessage(save.error)}</Notice> : null}
      <form id="menu-form" className="stack" onSubmit={submit}>
        <Field label="メニュー名">
          {(p) => <input {...p} required maxLength={100} value={name} onChange={(e) => setName(e.target.value)} />}
        </Field>
        <Field label="説明（任意）" hint="予約ページに表示されます">
          {(p) => <textarea {...p} rows={3} maxLength={1000} value={description} onChange={(e) => setDescription(e.target.value)} />}
        </Field>
        <div className="row">
          <Field label="所要時間（分）" hint={menu ? "変えても、作成済みの枠の長さは変わりません" : undefined}>
            {(p) => (
              <input {...p} type="number" required min={5} max={480} step={5} value={durationMinutes} onChange={(e) => setDuration(Number(e.target.value))} />
            )}
          </Field>
          <Field label="料金（円）">
            {(p) => <input {...p} type="number" required min={0} step={100} value={priceJpy} onChange={(e) => setPrice(Number(e.target.value))} />}
          </Field>
        </div>
        {menu ? (
          <label className="check">
            <input type="checkbox" checked={active} onChange={(e) => setActive(e.target.checked)} />
            予約ページに掲載する
          </label>
        ) : null}
      </form>
    </Dialog>
  );
}
