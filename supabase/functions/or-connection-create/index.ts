/**
 * or-connection-create , store an encrypted connection for a subaccount.
 *
 * The platform's browser already encrypted the credential and label with
 * the user's ORK before calling. OR stores ciphertext only; cannot decrypt.
 *
 * Auth: same modes as or-sync (platform via X-Platform-API-Key, direct via JWT).
 *
 * POST body:
 *   subaccount_id?:        uuid    required in platform mode
 *   provider_type:         string  any registered provider slug , see
 *                                   _shared/providers/dispatch.ts
 *   encrypted_label:       string  base64 AES-256-GCM (ORK-encrypted)
 *   encrypted_credentials: string  base64 AES-256-GCM (ORK-encrypted)
 *
 * Response:
 *   {
 *     connection_id: uuid,
 *     // OR-T0328: same fields as or-link-complete. Not a refusal, just a
 *     // flag: false / nonzero means the integrator has not called
 *     // or-sync-key-register for this subaccount yet.
 *     opk_registered: boolean,
 *     parked_item_count: number,
 *   }
 */

import { buildCorsHeaders, jsonResponse, readBoundedText } from '../_shared/http.ts';
import { authenticateRequest, resolveSubaccount, isAuthError } from '../_shared/platform-auth.ts';
import { getProvider, listProviderSlugs } from '../_shared/providers/dispatch.ts';
import { wrapSentryHandler, reportError } from '../_shared/sentry.ts';

Deno.serve(wrapSentryHandler(async (req: Request) => {
  const cors = buildCorsHeaders(req);
  if (req.method === 'OPTIONS') return new Response('ok', { headers: cors });
  if (req.method !== 'POST') return jsonResponse({ error: 'Method not allowed' }, 405, cors);

  try {
    const ctx = await authenticateRequest(req);
    if (isAuthError(ctx)) return jsonResponse({ error: ctx.message }, ctx.status, cors);

    const raw = await readBoundedText(req);
    if (raw === null) return jsonResponse({ error: 'Request body too large' }, 413, cors);

    const body = JSON.parse(raw) as {
      subaccount_id?: string;
      provider_type?: string;
      encrypted_label?: string;
      encrypted_credentials?: string;
    };

    if (!body.provider_type || !getProvider(body.provider_type)) {
      return jsonResponse(
        { error: `provider_type must be one of: ${listProviderSlugs().join(', ')}` },
        400, cors,
      );
    }
    if (!body.encrypted_credentials || typeof body.encrypted_credentials !== 'string') {
      return jsonResponse({ error: 'encrypted_credentials required (base64 string)' }, 400, cors);
    }
    // Cap ciphertext size to prevent abuse (~64 KB is plenty for an API key).
    if (body.encrypted_credentials.length > 65536 || (body.encrypted_label?.length ?? 0) > 4096) {
      return jsonResponse({ error: 'encrypted payload too large' }, 413, cors);
    }

    const subaccountId = await resolveSubaccount(ctx, body.subaccount_id);
    if (isAuthError(subaccountId)) return jsonResponse({ error: subaccountId.message }, subaccountId.status, cors);

    const { data: created, error: insErr } = await ctx.serviceClient
      .from('connections')
      .insert({
        subaccount_id: subaccountId,
        provider_type: body.provider_type,
        encrypted_label: body.encrypted_label ?? null,
        encrypted_credentials: body.encrypted_credentials,
        credentials_key_version: 1,
        status: 'active',
      })
      .select('id')
      .single();

    if (insErr || !created) {
      console.error('[or-connection-create] insert failed:', insErr);
      await reportError(insErr ?? new Error('connection insert returned no data'), 'or-connection-create', req);
      return jsonResponse({ error: 'DatabaseError', code: insErr?.code ?? 'unknown' }, 500, cors);
    }

    // OR-T0328: flag, do not refuse, a subaccount with no background-sync
    // seal key (OPK) registered, and report how many quiltt_webhook_inbox
    // rows are parked for it right now. Read-only, no key material touched.
    const { data: opkRow } = await ctx.serviceClient
      .from('subaccounts')
      .select('opk_public')
      .eq('id', subaccountId)
      .maybeSingle();
    const { count: parkedItemCount, error: parkedErr } = await ctx.serviceClient
      .from('quiltt_webhook_inbox')
      .select('event_id', { count: 'exact', head: true })
      .eq('subaccount_id', subaccountId)
      .is('processed_at', null)
      .not('opk_deferred_at', 'is', null);
    if (parkedErr) {
      console.warn('[or-connection-create] parked count failed:', parkedErr.message);
    }

    return jsonResponse(
      {
        connection_id: created.id as string,
        opk_registered: opkRow?.opk_public != null,
        parked_item_count: parkedItemCount ?? 0,
      },
      200,
      cors,
    );
  } catch (err) {
    console.error('[or-connection-create] fatal:', err);
    await reportError(err, 'or-connection-create', req);
    return jsonResponse({ error: 'InternalError' }, 500, cors);
  }
}, 'or-connection-create'));
