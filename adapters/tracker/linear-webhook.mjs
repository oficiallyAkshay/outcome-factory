// One webhook per team and address: a repeat updates the one that is there (new secret) and makes none twice.
// A team that fails does not stop the others; the failures are thrown together at the end.
export async function registerWebhooks({ gql, teams, teamIdOf, url, secret }) {
  const there = (await gql(`query{webhooks(first:250){nodes{id url team{id}}}}`))?.webhooks?.nodes ?? [], failed = [];
  for (const key of teams) try {
    const teamId = await teamIdOf(key), old = there.find(w => w.url === url && w.team?.id === teamId);
    if (old) await gql(`mutation($id:String!,$input:WebhookUpdateInput!){webhookUpdate(id:$id,input:$input){success}}`, { id: old.id, input: { secret, enabled: true } });
    else await gql(`mutation($input:WebhookCreateInput!){webhookCreate(input:$input){success}}`, { input: { url, secret, teamId, resourceTypes: ['Issue'] } });
  } catch (e) { failed.push(`${key}: ${String(e?.message ?? e).split('\n')[0].slice(0, 200)}`); }
  if (failed.length) throw new Error(`linear webhooks not made for ${failed.join('; ')}`);
}
