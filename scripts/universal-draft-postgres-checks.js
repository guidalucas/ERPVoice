import assert from 'node:assert/strict';

export async function runUniversalDraftChecks({ db, sql, check }) {
  const owner = '59899000967', other = '59899000968'; let sequence = 0;
  const id = () => `universal-draft-check-${++sequence}`;
  const context = (businessId = owner, actorId = owner) => ({ businessId, actorId, channel: 'panel', permissions: ['inventory:receive', 'accounts:charge', 'accounts:payment'] });
  const seed = async () => ({
    product: await db.createProductRecord({ name: `Draft SKU ${id()}`, stockAvailable: 2, unit: 'unit', price: 99 }, owner, { operationId: id() }),
    client: await db.createClientRecord({ name: `Draft cliente ${id()}`, operationId: id() }, owner),
  });
  const text = 'Ingresaron tres unidades y cargá siete a la cuenta.';
  const actions = ({ product, client }) => [
    { itemId: 'stock', type: 'stock.receive', target: { kind: 'existing', skuId: product.id }, quantity: { value: 3, unit: 'unit' } },
    { itemId: 'money', type: 'account.charge', target: { kind: 'existing', clientId: client.id }, amount: { value: 7, unit: 'legacy-money' }, reason: 'Cargo explícito revisado' },
  ];
  const model = (items, quote = text) => ({ ok: true, json: { contractVersion: 1, kind: 'proposal', actions: items, evidence: items.map(({ itemId }) => ({ itemId, quote })) } });
  const correctionText = 'Ahora son cuatro.';
  const patchModel = (patches = [{ itemId: 'stock', changes: { quantity: { value: 4 } } }]) => ({ ok: true, json: { contractVersion: 1, kind: 'patch', patches, evidence: patches.map(({ itemId }) => ({ itemId, quote: 'cuatro' })) } });
  const provider = (response) => {
    const fake = { calls: 0, complete: async () => { fake.calls++; return response; } }; return fake;
  };
  const forbiddenProvider = async () => { assert.fail('replay or stale reply must not call the interpretation provider'); };
  const confirmation = ({ version, digest }) => ({ version, digest });
  const prepare = (request, fake, ctx = context()) => db.prepareUniversalDraft(request, ctx, { complete: fake.complete });
  const confirm = (preview, ctx = context()) => db.confirmUniversalDraft(preview.draftId, confirmation(preview), ctx);
  const state = async (drafts = false) => {
    const result = {};
    for (const table of ['products', 'clients', 'proveedores', 'pedidos', 'universal_operations', 'inventory_operations', 'account_operations', 'party_operations', 'order_operations', 'inventory_movements', 'account_movements', 'transactions', ...(drafts ? ['universal_drafts', 'universal_draft_commands'] : [])]) result[table] = (await sql.query(`SELECT * FROM ${table} WHERE owner_phone=$1 ORDER BY 1,2`, [owner])).rows;
    return result;
  };
  const laterStock = (product) => db.executeInventoryOperation({ contractVersion: 1, businessId: owner, operationId: id(), actions: [{ itemId: 'later', type: 'stock.receive', target: { kind: 'existing', skuId: product.id }, quantity: { value: 1, unit: 'unit' } }] }, context());

  await check('universal draft: archived L prevents a confirmable S/M/L receipt before any stock changes', async () => {
    const name=`Camiseta Boca Juniors titular 2026 jugador ${id()}`;
    const product=await db.createProductRecord({name,productType:'Camiseta',productModel:name,size:'L',stockAvailable:1,price:65000},owner,{operationId:id()});
    await sql.query("UPDATE products SET inventory_status='inactive' WHERE owner_phone=$1 AND id=$2",[owner,product.id]);
    const entries=['S','M','L'].map(size=>({itemId:`receipt-${size}`,type:'stock.receive',
      target:{kind:'new',sku:{name,productType:'Camiseta',productModel:name,size,unit:'unit'}},quantity:{value:1,unit:'unit'}}));
    const before=await state();
    const preview=await prepare({requestId:id(),text},provider(model(entries)));
    assert.equal(preview.status,'awaiting_clarification');assert.equal(preview.plan,undefined);
    assert.match(preview.question,/variante L.*desactivado/);assert.match(preview.question,/reactivarlo.*chat/);
    assert.deepEqual(await state(),before);
    await assert.rejects(confirm(preview),error=>error.code==='DRAFT_NOT_READY');
    const onlyS=await prepare({requestId:id(),text},provider(model(entries.slice(0,1))));
    assert.equal(onlyS.status,'awaiting_confirmation');
    await confirm(onlyS);
    const after=await state();
    const variants=after.products.filter(row=>row.name===name);
    assert.equal(variants.length,2);
    assert.equal(variants.find(row=>row.size==='S').inventory_status,'active');
    assert.equal(variants.find(row=>row.size==='L').inventory_status,'inactive');
    assert.equal(Number(variants.find(row=>row.size==='L').stock_available),1);
  });

  await check('universal draft: a stock query during revision preserves the proposal and can be followed by a correction', async () => {
    const {product}=await seed();
    const ctx={...context(),permissions:[...context().permissions,'inventory:read']};
    const entry={itemId:'stock',type:'stock.receive',target:{kind:'existing',skuId:product.id},quantity:{value:1,unit:'unit'}};
    const initial=await prepare({requestId:id(),text},provider(model([entry])),ctx);
    const before=await state(),reply='Consultá el inventario';
    const query={ok:true,json:{contractVersion:1,kind:'query',queries:[{itemId:'query',type:'inventory.query',selector:{kind:'ids',ids:[product.id]}}],evidence:[{itemId:'query',quote:reply}]}};
    const inspected=await db.replyUniversalDraft(initial.draftId,{requestId:id(),version:initial.version,text:reply},ctx,{complete:provider(query).complete});
    assert.equal(inspected.status,'awaiting_clarification');assert.match(inspected.question,/Draft SKU/);
    assert.deepEqual(inspected.plan,initial.plan);assert.deepEqual(inspected.review,initial.review);
    assert.deepEqual(await state(),before);
    const corrected=await db.replyUniversalDraft(initial.draftId,{requestId:id(),version:inspected.version,text:correctionText},ctx,{complete:provider(patchModel()).complete});
    assert.equal(corrected.status,'awaiting_confirmation');assert.equal(corrected.plan.actions[0].quantity.value,4);
    const applied=await confirm(corrected,ctx);
    assert.equal(applied.status,'applied');
    assert.equal(Number((await state()).products.find(row=>row.id===product.id).stock_available),6);
  });

  await check('universal draft: zero-addition reactivation preserves stock while cancellation, stale review and expiry write nothing',async()=>{
    const ctx={...context(),permissions:['inventory:create','inventory:update']};
    for(const mode of ['confirm','cancel','stale','expired']) {
      const sku={name:`Reactivación ${mode} ${id()}`,size:'L',unit:'unit',attributes:{}};
      const product=await db.createProductRecord({...sku,stockAvailable:3,price:65000,priceCurrency:'ARS'},owner,{operationId:id()});
      await sql.query("UPDATE products SET inventory_status='inactive',inventory_revision=inventory_revision+1 WHERE owner_phone=$1 AND id=$2",[owner,product.id]);
      const source=`Reactivá ${sku.name} conservando el stock.`;
      const item={itemId:'restore',type:'sku.create',target:{kind:'new',sku},reactivate:{skuId:product.id},initialStock:{available:0,reserved:0},reason:'Recuperación solicitada'};
      const preview=await prepare({requestId:id(),text:source},provider(model([item],source)),ctx);
      assert.equal(preview.status,'awaiting_confirmation');assert.equal(preview.plan.actions[0].price,undefined);
      if(mode==='stale') await sql.query('UPDATE products SET inventory_revision=inventory_revision+1 WHERE owner_phone=$1 AND id=$2',[owner,product.id]);
      if(mode==='expired') await sql.query("UPDATE universal_drafts SET expires_at=NOW()-INTERVAL '1 minute' WHERE owner_phone=$1 AND draft_id=$2",[owner,preview.draftId]);
      const before=await state();
      if(mode==='cancel') await db.cancelUniversalDraft(preview.draftId,confirmation(preview),ctx);
      else if(mode==='stale'||mode==='expired') await assert.rejects(confirm(preview,ctx),error=>error.code===(mode==='stale'?'REVISION_MISMATCH':'DRAFT_EXPIRED'));
      else {
        const result=await confirm(preview,ctx);
        assert.equal(result.result.domainResult.items[0].reactivated,true);
        const row=(await state()).products.find(row=>row.id===product.id);
        assert.equal(row.inventory_status,'active');assert.equal(Number(row.stock_available),3);assert.equal(Number(row.price),65000);
        const after=await state();assert.deepEqual(await confirm(preview,ctx),result);assert.deepEqual(await state(),after);
      }
      if(mode!=='confirm') assert.deepEqual(await state(),before);
    }
  });

  await check('universal draft: ready mixed preview is effect free and concurrent confirmation stores exact effects and frozen receipts once', async () => {
    const fixture = await seed(), fake = provider(model(actions(fixture))), request = { requestId: id(), text };
    await sql.query("UPDATE products SET name='River',product_type='Camiseta',product_model='Titular',size='M' WHERE owner_phone=$1 AND id=$2",[owner,fixture.product.id]);
    const before=await state();
    const preview = await prepare(request, fake); assert.equal(fake.calls, 1); assert.equal(preview.status, 'awaiting_confirmation'); assert.equal(preview.version, 1);
    assert.deepEqual(await state(), before); assert.equal(preview.plan.operationId, `draft-operation:${preview.draftId}`); assert.equal(preview.evidence.length, 2); assert.ok(preview.trace);
    assert.equal(preview.review[0].title,'Ingreso de existencias · River');
    assert.ok(preview.review[0].details.includes('Tipo: Camiseta'));
    assert.deepEqual(await db.getUniversalDraft(preview.draftId, context()), preview);
    const [one, two] = await Promise.all([confirm(preview), confirm(preview)]); assert.deepEqual(one, two); assert.equal(one.status, 'applied'); assert.equal(one.result.domain, 'mixed');
    assert.deepEqual(one.result.receipts.map(({ items }) => items[0].type), ['stock.receive', 'account.charge']);
    const after = await state(); assert.equal(Number(after.products.find(({ id }) => id === fixture.product.id).stock_available), 5); assert.equal(Number(after.clients.find(({ id }) => id === fixture.client.id).debt), 7);
    assert.equal(after.universal_operations.length, before.universal_operations.length + 1); assert.equal(after.inventory_movements.length, before.inventory_movements.length + 1); assert.equal(after.account_movements.length, before.account_movements.length + 1); assert.equal(after.transactions.length, before.transactions.length + 2);
    assert.deepEqual(after.universal_operations.find(({ operation_id }) => operation_id === one.result.operationId).result_json, one.result);
    await laterStock(fixture.product); const later = await state(true);
    assert.deepEqual(await db.prepareUniversalDraft(request, context(), { complete: forbiddenProvider }), preview); assert.deepEqual(await confirm(preview), one); assert.deepEqual(await state(true), later);
  });

  await check('universal draft: clarification reply advances version, combines text and replays original commands without provider calls', async () => {
    const fixture = await seed(), firstProvider = provider({ ok: true, json: { contractVersion: 1, kind: 'clarification', question: '¿Cuántas unidades ingresaron?' } });
    const initialRequest = { requestId: id(), text: 'Recibí mercadería.' }, initial = await prepare(initialRequest, firstProvider), before = await state();
    assert.equal(initial.status, 'awaiting_clarification'); assert.match(initial.question, /Cuántas/); assert.equal(initial.plan, undefined);
    const replyRequest = { requestId: id(), text, version: initial.version }, readyProvider = provider(model(actions(fixture)));
    const complete=readyProvider.complete;
    readyProvider.complete=async options=>{
      const supplied=JSON.parse(options.messages[1].content);
      assert.deepEqual(supplied.clarifications,[{question:initial.question,answer:text}]);
      return complete(options);
    };
    const ready = await db.replyUniversalDraft(initial.draftId, replyRequest, context(), { complete: readyProvider.complete });
    assert.equal(ready.version, 2); assert.equal(ready.text, `${initial.text}\n${text}`); assert.equal(ready.status, 'awaiting_confirmation'); assert.equal(readyProvider.calls, 1); assert.deepEqual(await state(), before);
    assert.deepEqual(ready.clarifications,[{question:initial.question,answer:text}]);
    assert.deepEqual(await db.prepareUniversalDraft(initialRequest, context(), { complete: forbiddenProvider }), initial);
    assert.deepEqual(await db.replyUniversalDraft(initial.draftId, replyRequest, context(), { complete: forbiddenProvider }), ready);
    await assert.rejects(db.replyUniversalDraft(initial.draftId, { requestId: id(), text: 'otra respuesta', version: 1 }, context(), { complete: forbiddenProvider }), { code: 'DRAFT_VERSION_MISMATCH' });
    assert.equal((await confirm(ready)).status, 'applied');
  });

  await check('universal draft: invalid/unavailable interpretation leaves all state unchanged and permits retry with the same request ID', async () => {
    const fixture = await seed();
    for (const [response, code] of [[{ ok: true, json: { contractVersion: 1, kind: 'proposal', actions: [], evidence: [] } }, 'INTERPRETATION_INVALID'], [{ ok: false, reason: 'provider_unavailable' }, 'INTERPRETATION_UNAVAILABLE']]) {
      const request = { requestId: id(), text }, before = await state(true), fake = provider(response);
      await assert.rejects(prepare(request, fake), error => {
        assert.equal(error.code,code);
        if(code==='INTERPRETATION_INVALID') { assert.match(error.message,/Ejemplo de formato/);assert.match(error.message,/Corregí la solicitud/); }
        return true;
      }); assert.equal(fake.calls, 1); assert.deepEqual(await state(true), before);
      const ready = await prepare(request, provider(model(actions(fixture)))); assert.equal(ready.status, 'awaiting_confirmation');
    }
  });

  await check('universal draft: stale catalog snapshot rejects every mixed effect without changing pending draft or receipts', async () => {
    const fixture = await seed(), preview = await prepare({ requestId: id(), text }, provider(model(actions(fixture))));
    await laterStock(fixture.product); const before = await state(true);
    await assert.rejects(confirm(preview), { code: 'REVISION_MISMATCH' }); assert.deepEqual(await state(true), before);
    assert.equal((await db.getUniversalDraft(preview.draftId, context())).status, 'awaiting_confirmation');
  });

  await check('universal draft: actor/tenant, expiry, digest/version and cancellation scope protect confirmation', async () => {
    const fixture = await seed(), preview = await prepare({ requestId: id(), text }, provider(model(actions(fixture)))), before = await state();
    for (const ctx of [context(other), context(owner, other)]) {
      await assert.rejects(db.getUniversalDraft(preview.draftId, ctx), { code: 'DRAFT_NOT_FOUND' }); await assert.rejects(confirm(preview, ctx), { code: 'DRAFT_NOT_FOUND' });
    }
    await assert.rejects(db.confirmUniversalDraft(preview.draftId, { ...confirmation(preview), version: preview.version + 1 }, context()), { code: 'DRAFT_VERSION_MISMATCH' });
    await assert.rejects(db.confirmUniversalDraft(preview.draftId, { ...confirmation(preview), digest: preview.digest === '0'.repeat(64) ? '1'.repeat(64) : '0'.repeat(64) }, context()), { code: 'DRAFT_VERSION_MISMATCH' });
    const cancelled = await db.cancelUniversalDraft(preview.draftId, confirmation(preview), context()); assert.equal(cancelled.status, 'cancelled'); assert.deepEqual(await db.cancelUniversalDraft(preview.draftId, confirmation(preview), context()), cancelled);
    await assert.rejects(confirm(preview), { code: 'DRAFT_NOT_PENDING' }); assert.deepEqual(await state(), before);
    const expiring = await prepare({ requestId: id(), text }, provider(model(actions(fixture))));
    await sql.query("UPDATE universal_drafts SET expires_at=NOW()-INTERVAL '1 minute' WHERE owner_phone=$1 AND draft_id=$2", [owner, expiring.draftId]);
    await assert.rejects(confirm(expiring), { code: 'DRAFT_EXPIRED' }); assert.deepEqual(await state(), before);
    assert.equal((await db.cancelUniversalDraft(expiring.draftId,confirmation(expiring),context())).status,'cancelled');
  });

  await check('universal draft: request collisions fail before provider execution and preserve original prepare/reply responses', async () => {
    const fixture = await seed(), request = { requestId: id(), text }, preview = await prepare(request, provider(model(actions(fixture)))), before = await state(true);
    await assert.rejects(db.prepareUniversalDraft({ ...request, text: 'Intención distinta' }, context(), { complete: forbiddenProvider }), { code: 'IDEMPOTENCY_CONFLICT' }); assert.deepEqual(await state(true), before);
    const initial = await prepare({ requestId: id(), text: 'Falta una cantidad' }, provider({ ok: true, json: { contractVersion: 1, kind: 'clarification', question: '¿Cantidad?' } }));
    const reply = { requestId: id(), version: initial.version, text }, ready = await db.replyUniversalDraft(initial.draftId, reply, context(), { complete: provider(model(actions(fixture))).complete });
    const after = await state(true); await assert.rejects(db.replyUniversalDraft(initial.draftId, { ...reply, text: 'Otra cantidad' }, context(), { complete: forbiddenProvider }), { code: 'IDEMPOTENCY_CONFLICT' }); assert.deepEqual(await state(true), after);
    assert.deepEqual(await db.prepareUniversalDraft(request, context(), { complete: forbiddenProvider }), preview); assert.deepEqual(await db.replyUniversalDraft(initial.draftId, reply, context(), { complete: forbiddenProvider }), ready);
  });

  await check('universal draft correction: per-item patch retains other actions, resets confirmation and applies corrected quantities once', async () => {
    const fixture = await seed(), initial = await prepare({ requestId: id(), text }, provider(model(actions(fixture)))), before = await state();
    const request = { requestId: id(), text: correctionText, version: initial.version }, fake = provider(patchModel());
    const corrected = await db.replyUniversalDraft(initial.draftId, request, context(), { complete: fake.complete });
    assert.equal(corrected.status, 'awaiting_confirmation'); assert.equal(corrected.version, initial.version + 1); assert.notEqual(corrected.digest, initial.digest); assert.equal(fake.calls, 1); assert.deepEqual(await state(), before);
    assert.deepEqual(corrected.plan.actions.map(({ itemId }) => itemId), initial.plan.actions.map(({ itemId }) => itemId));
    assert.deepEqual(corrected.plan.actions[1], initial.plan.actions[1]); assert.deepEqual(corrected.plan.actions[0], { ...initial.plan.actions[0], quantity: { ...initial.plan.actions[0].quantity, value: 4 } });
    assert.deepEqual(corrected.evidence.find(({ itemId }) => itemId === 'money'), initial.evidence.find(({ itemId }) => itemId === 'money'));
    await assert.rejects(confirm(initial), { code: 'DRAFT_VERSION_MISMATCH' });
    const [one, two] = await Promise.all([confirm(corrected), confirm(corrected)]); assert.deepEqual(one, two); assert.equal(one.status, 'applied');
    const after = await state(); assert.equal(Number(after.products.find(({ id }) => id === fixture.product.id).stock_available), 6); assert.equal(Number(after.clients.find(({ id }) => id === fixture.client.id).debt), 7);
    assert.equal(after.inventory_movements.length, before.inventory_movements.length + 1); assert.equal(after.account_movements.length, before.account_movements.length + 1);
    assert.deepEqual(await db.replyUniversalDraft(initial.draftId, request, context(), { complete: forbiddenProvider }), corrected); assert.deepEqual(await state(), after);
  });

  await check('universal draft correction: clarification retains reviewed plan and evidence until a later patch resolves it', async () => {
    const fixture = await seed(), initial = await prepare({ requestId: id(), text }, provider(model(actions(fixture)))), before = await state();
    const clarification = await db.replyUniversalDraft(initial.draftId, { requestId: id(), text: 'La cantidad está mal.', version: initial.version }, context(), { complete: provider({ ok: true, json: { contractVersion: 1, kind: 'clarification', question: '¿Cuántas unidades son?' } }).complete });
    assert.equal(clarification.status, 'awaiting_clarification'); assert.deepEqual(clarification.plan, initial.plan); assert.deepEqual(clarification.evidence, initial.evidence); assert.deepEqual(clarification.review, initial.review);
    await assert.rejects(confirm(clarification), { code: 'DRAFT_NOT_READY' }); assert.deepEqual(await state(), before);
    const corrected = await db.replyUniversalDraft(initial.draftId, { requestId: id(), text: correctionText, version: clarification.version }, context(), { complete: provider(patchModel()).complete });
    assert.equal(corrected.version, initial.version + 2); assert.equal(corrected.plan.actions[0].quantity.value, 4); assert.deepEqual(corrected.plan.actions.map(({ itemId }) => itemId), initial.plan.actions.map(({ itemId }) => itemId)); assert.deepEqual(await state(), before);
  });

  await check('universal draft correction: unknown IDs, forged targets/authority and concurrent outdated patches preserve all effects', async () => {
    const fixture = await seed(), initial = await prepare({ requestId: id(), text }, provider(model(actions(fixture))));
    for (const patches of [[{ itemId: 'unknown', changes: { quantity: { value: 4 } } }], [{ itemId: 'stock', changes: { target: { kind: 'existing', skuId: 'forged' }, quantity: { value: 4 } } }], [{ itemId: 'stock', changes: { expectedRevision: 99, quantity: { value: 4 } } }]]) {
      const before = await state(true); await assert.rejects(db.replyUniversalDraft(initial.draftId, { requestId: id(), text: correctionText, version: initial.version }, context(), { complete: provider(patchModel(patches)).complete }), { code: 'INTERPRETATION_INVALID' }); assert.deepEqual(await state(true), before);
    }
    const before = await state(), results = await Promise.allSettled([1, 2].map(() => db.replyUniversalDraft(initial.draftId, { requestId: id(), text: correctionText, version: initial.version }, context(), { complete: provider(patchModel()).complete })));
    assert.equal(results.filter(({ status }) => status === 'fulfilled').length, 1); assert.equal(results.find(({ status }) => status === 'rejected').reason.code, 'DRAFT_VERSION_MISMATCH');
    assert.equal((await db.getUniversalDraft(initial.draftId, context())).version, initial.version + 1); assert.deepEqual(await state(), before);
  });

  await check('universal draft correction: preview-update SQL failure rolls back version and command and exact retry succeeds', async () => {
    const fixture = await seed(), initial = await prepare({ requestId: id(), text }, provider(model(actions(fixture)))), request = { requestId: id(), text: correctionText, version: initial.version }, before = await state(true);
    await sql.query(`CREATE FUNCTION universal_draft_patch_failure() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF NEW.owner_phone='${owner}' AND NEW.draft_id='${initial.draftId}' AND NEW.version>OLD.version THEN RAISE EXCEPTION 'draft patch persistence failure'; END IF; RETURN NEW; END $$; CREATE TRIGGER universal_draft_patch_failure BEFORE UPDATE ON universal_drafts FOR EACH ROW EXECUTE FUNCTION universal_draft_patch_failure()`);
    try { await assert.rejects(db.replyUniversalDraft(initial.draftId, request, context(), { complete: provider(patchModel()).complete }), /draft patch persistence failure/); } finally { await sql.query('DROP TRIGGER universal_draft_patch_failure ON universal_drafts; DROP FUNCTION universal_draft_patch_failure()'); }
    assert.deepEqual(await state(true), before);
    const corrected = await db.replyUniversalDraft(initial.draftId, request, context(), { complete: provider(patchModel()).complete }); assert.equal(corrected.version, initial.version + 1); assert.equal(corrected.plan.actions[0].quantity.value, 4);
    assert.deepEqual(await db.replyUniversalDraft(initial.draftId, request, context(), { complete: forbiddenProvider }), corrected);
  });

  await check('universal draft: command persistence and applied-status SQL failures roll back drafts/effects/receipts and permit exact retry', async () => {
    const fixture = await seed(), request = { requestId: id(), text }, before = await state(true);
    await sql.query(`CREATE FUNCTION universal_draft_command_failure() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF NEW.owner_phone='${owner}' AND NEW.request_id='${request.requestId}' THEN RAISE EXCEPTION 'draft command persistence failure'; END IF; RETURN NEW; END $$; CREATE TRIGGER universal_draft_command_failure BEFORE INSERT ON universal_draft_commands FOR EACH ROW EXECUTE FUNCTION universal_draft_command_failure()`);
    try { await assert.rejects(prepare(request, provider(model(actions(fixture)))), /draft command persistence failure/); } finally { await sql.query('DROP TRIGGER universal_draft_command_failure ON universal_draft_commands; DROP FUNCTION universal_draft_command_failure()'); }
    assert.deepEqual(await state(true), before); const preview = await prepare(request, provider(model(actions(fixture)))), pending = await state(true);
    await sql.query(`CREATE FUNCTION universal_draft_applied_failure() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF NEW.owner_phone='${owner}' AND NEW.draft_id='${preview.draftId}' AND NEW.status='applied' THEN RAISE EXCEPTION 'draft applied persistence failure'; END IF; RETURN NEW; END $$; CREATE TRIGGER universal_draft_applied_failure BEFORE UPDATE ON universal_drafts FOR EACH ROW EXECUTE FUNCTION universal_draft_applied_failure()`);
    try { await assert.rejects(confirm(preview), /draft applied persistence failure/); } finally { await sql.query('DROP TRIGGER universal_draft_applied_failure ON universal_drafts; DROP FUNCTION universal_draft_applied_failure()'); }
    assert.deepEqual(await state(true), pending); const result = await confirm(preview); assert.equal(result.status, 'applied'); const after = await state(true); assert.deepEqual(await confirm(preview), result); assert.deepEqual(await state(true), after);
  });
}
