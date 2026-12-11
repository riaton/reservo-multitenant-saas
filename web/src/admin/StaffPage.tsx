import { useMutation, useQueryClient } from "@tanstack/react-query";
import { type FormEvent, useState } from "react";
import { Navigate } from "react-router";
import { useUser } from "../auth/AuthProvider";
import { errorMessage, tenantApi, unwrap } from "../api/client";
import { Badge, Button, Dialog, Empty, Field, Loading, Notice, PageHeader } from "../ui/ui";
import { keys, type Staff, useStaff } from "./queries";

const roleLabel = { manager: "店舗管理者", staff: "スタッフ" } as const;

export function StaffPage() {
  const user = useUser();
  const staff = useStaff();
  const [inviting, setInviting] = useState(false);
  const [removing, setRemoving] = useState<Staff | undefined>();
  if (user.role !== "manager") return <Navigate to="/app" replace />;

  const items = staff.data?.items ?? [];
  return (
    <>
      <PageHeader
        title="スタッフ"
        lead="この店舗の管理画面を使える人です。招待すると、仮パスワードの書かれたメールが届きます。"
        actions={
          <Button variant="primary" onClick={() => setInviting(true)}>
            スタッフを招待
          </Button>
        }
      />
      {staff.isPending ? <Loading /> : null}
      {staff.isError ? <Notice>{errorMessage(staff.error)}</Notice> : null}
      {staff.data && items.length === 0 ? <Empty title="スタッフがいません" /> : null}
      {items.length > 0 ? (
        <div className="table-wrap">
          <table className="table">
            <thead>
              <tr>
                <th scope="col">名前</th>
                <th scope="col">ロール</th>
                <th scope="col">状態</th>
                <th scope="col">
                  <span className="visually-hidden">操作</span>
                </th>
              </tr>
            </thead>
            <tbody>
              {items.map((s) => (
                <tr key={s.userId}>
                  <td>
                    <span className="cell-title">
                      {s.displayName}
                      {s.userId === user.userId ? <span className="muted">（あなた）</span> : null}
                    </span>
                    <span className="cell-sub">{s.email}</span>
                  </td>
                  <td>{roleLabel[s.role]}</td>
                  <td>{s.status === "active" ? <Badge tone="good">利用中</Badge> : <Badge tone="warn">招待中</Badge>}</td>
                  <td className="actions">
                    {s.userId !== user.userId ? (
                      <Button variant="ghost" onClick={() => setRemoving(s)}>
                        削除
                      </Button>
                    ) : null}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      ) : null}
      {inviting ? <InviteDialog onClose={() => setInviting(false)} /> : null}
      {removing ? <RemoveDialog staff={removing} onClose={() => setRemoving(undefined)} /> : null}
    </>
  );
}

function InviteDialog({ onClose }: { onClose: () => void }) {
  const queryClient = useQueryClient();
  const [email, setEmail] = useState("");
  const [displayName, setDisplayName] = useState("");
  const [role, setRole] = useState<Staff["role"]>("staff");
  const invite = useMutation({
    mutationFn: () => unwrap(tenantApi.POST("/v1/staff", { body: { email: email.trim(), displayName: displayName.trim(), role } })),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: keys.staff });
      onClose();
    },
  });

  function submit(event: FormEvent) {
    event.preventDefault();
    invite.mutate();
  }

  return (
    <Dialog
      open
      title="スタッフを招待"
      onClose={onClose}
      footer={
        <>
          <Button variant="ghost" onClick={onClose}>
            やめる
          </Button>
          <Button type="submit" form="invite-form" variant="primary" busy={invite.isPending}>
            招待メールを送る
          </Button>
        </>
      }
    >
      {invite.error ? <Notice>{errorMessage(invite.error)}</Notice> : null}
      <form id="invite-form" className="stack" onSubmit={submit}>
        <Field label="名前">
          {(p) => <input {...p} required maxLength={50} value={displayName} onChange={(e) => setDisplayName(e.target.value)} />}
        </Field>
        <Field label="メールアドレス" hint="別の店舗で使われているアドレスは登録できません">
          {(p) => <input {...p} type="email" required value={email} onChange={(e) => setEmail(e.target.value)} />}
        </Field>
        <fieldset className="choice-list">
          <legend>ロール</legend>
          <label className="choice">
            <input type="radio" name="role" checked={role === "staff"} onChange={() => setRole("staff")} />
            <span>
              スタッフ<span className="muted">：予約の確認と変更ができます</span>
            </span>
          </label>
          <label className="choice">
            <input type="radio" name="role" checked={role === "manager"} onChange={() => setRole("manager")} />
            <span>
              店舗管理者<span className="muted">：メニュー、予約枠、スタッフ、店舗の設定も変えられます</span>
            </span>
          </label>
        </fieldset>
      </form>
    </Dialog>
  );
}

function RemoveDialog({ staff, onClose }: { staff: Staff; onClose: () => void }) {
  const queryClient = useQueryClient();
  const remove = useMutation({
    mutationFn: () => unwrap(tenantApi.DELETE("/v1/staff/{userId}", { params: { path: { userId: staff.userId } } })),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: keys.staff });
      onClose();
    },
  });
  return (
    <Dialog
      open
      title="スタッフを削除"
      onClose={onClose}
      footer={
        <>
          <Button variant="ghost" onClick={onClose}>
            やめる
          </Button>
          <Button variant="danger" busy={remove.isPending} onClick={() => remove.mutate()}>
            削除する
          </Button>
        </>
      }
    >
      {remove.error ? <Notice>{errorMessage(remove.error)}</Notice> : null}
      <p>
        {staff.displayName}（{staff.email}）を削除します。このアカウントではサインインできなくなります。
      </p>
    </Dialog>
  );
}
