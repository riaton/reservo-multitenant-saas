import { useMutation, useQueryClient } from "@tanstack/react-query";
import { type FormEvent, useState } from "react";
import { useUser } from "../auth/AuthProvider";
import { ifMatch, mergePatch, tenantApi, unwrap } from "../api/client";
import { Button, Field, Notice, PageHeader } from "../ui/ui";
import { conflictMessage } from "./ReservationsPage";
import { keys } from "./queries";
import { useShop } from "./shop";

export function SettingsPage() {
  const shop = useShop();
  const user = useUser();
  const canEdit = user.role === "manager";
  const queryClient = useQueryClient();
  const [name, setName] = useState(shop.name);
  const [contactEmail, setContactEmail] = useState(shop.contactEmail);
  const [description, setDescription] = useState(shop.description ?? "");
  const [saved, setSaved] = useState(false);

  const save = useMutation({
    mutationFn: () =>
      unwrap(
        tenantApi.PATCH("/v1/tenant", {
          params: { header: ifMatch(shop.version) },
          headers: mergePatch,
          body: { name: name.trim(), contactEmail: contactEmail.trim(), description: description.trim() },
        }),
      ),
    onSuccess: (tenant) => {
      queryClient.setQueryData(keys.tenant, tenant);
      setSaved(true);
    },
  });

  const changed = name !== shop.name || contactEmail !== shop.contactEmail || description !== (shop.description ?? "");
  const bookingUrl = `${window.location.origin}/r/${shop.slug}`;

  function submit(event: FormEvent) {
    event.preventDefault();
    setSaved(false);
    save.mutate();
  }

  return (
    <>
      <PageHeader title="店舗の設定" lead="予約ページに表示される、お店の情報です。" />
      <section className="panel">
        <h2>予約ページ</h2>
        <p className="muted">このURLをお客様に案内してください。</p>
        <p className="url-row">
          <a href={bookingUrl} target="_blank" rel="noreferrer">
            {bookingUrl}
          </a>
          <Button variant="ghost" onClick={() => void navigator.clipboard?.writeText(bookingUrl)}>
            コピー
          </Button>
        </p>
      </section>
      <section className="panel">
        <h2>店舗の情報</h2>
        {save.error ? <Notice>{conflictMessage(save.error)}</Notice> : null}
        {saved && !changed ? <Notice tone="good">保存しました</Notice> : null}
        <form className="stack narrow" onSubmit={submit}>
          <Field label="店舗名">
            {(p) => <input {...p} required maxLength={100} disabled={!canEdit} value={name} onChange={(e) => setName(e.target.value)} />}
          </Field>
          <Field label="連絡先メールアドレス" hint="お店の連絡先です">
            {(p) => (
              <input {...p} type="email" required disabled={!canEdit} value={contactEmail} onChange={(e) => setContactEmail(e.target.value)} />
            )}
          </Field>
          <Field label="紹介文（任意）" hint="予約ページの店舗名の下に表示されます">
            {(p) => (
              <textarea {...p} rows={4} maxLength={1000} disabled={!canEdit} value={description} onChange={(e) => setDescription(e.target.value)} />
            )}
          </Field>
          <dl className="details">
            <dt>slug</dt>
            <dd>
              <code>{shop.slug}</code>
            </dd>
            <dt>タイムゾーン</dt>
            <dd>{shop.timezone}</dd>
          </dl>
          <p className="muted">slug とタイムゾーンは、プラットフォーム運営者だけが変更できます。</p>
          {canEdit ? (
            <div>
              <Button type="submit" variant="primary" disabled={!changed} busy={save.isPending}>
                保存
              </Button>
            </div>
          ) : (
            <p className="muted">店舗の情報を変更できるのは店舗管理者だけです。</p>
          )}
        </form>
      </section>
    </>
  );
}
