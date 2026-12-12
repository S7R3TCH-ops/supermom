create or replace function public.claim_push_subscription(
  p_endpoint text, p_p256dh text, p_auth text, p_user_agent text)
returns void
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_uid uuid := auth.uid();
  v_biz uuid := public.my_business_id();
begin
  if v_uid is null or v_biz is null then
    raise exception 'claim_push_subscription: not signed in or no business';
  end if;
  insert into public.push_subscriptions
    (user_id, business_id, endpoint, p256dh, auth, user_agent, last_seen_at, fail_count)
  values (v_uid, v_biz, p_endpoint, p_p256dh, p_auth, p_user_agent, now(), 0)
  on conflict (endpoint) do update set
    user_id      = excluded.user_id,
    business_id  = excluded.business_id,
    p256dh       = excluded.p256dh,
    auth         = excluded.auth,
    user_agent   = excluded.user_agent,
    last_seen_at = now(),
    fail_count   = case when public.push_subscriptions.user_id = excluded.user_id
                        then public.push_subscriptions.fail_count else 0 end;
end;
$$;
revoke execute on function public.claim_push_subscription(text, text, text, text) from public, anon;
grant execute on function public.claim_push_subscription(text, text, text, text) to authenticated;

drop policy if exists push_subscriptions_update on public.push_subscriptions;
create policy push_subscriptions_update on public.push_subscriptions for update
  using (user_id = auth.uid())
  with check (user_id = auth.uid() and business_id = public.my_business_id());
