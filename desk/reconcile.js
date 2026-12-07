import {
  checkEnvelope, checkReceipt, ensure, hash, publicCard, recoveryProtocols, verifyDocument,
} from '../exchange/wire.js';
import { parse } from './database.js';

function integrity(condition, message) {
  ensure(condition, 'INTEGRITY', message);
}

function reconcileOutgoing(db, authority, identity) {
  let outgoing = 0;
  let offered = 0;
  let stopped = 0;
  let delivered = 0;
  for (const row of db.all('SELECT * FROM outgoing')) {
    outgoing++;
    const packet = parse(row.packet);
    const header = checkEnvelope(packet, publicCard(identity), row.peer);
    integrity(hash(packet) === row.packet_hash && header.message === row.message
      && header.from === identity.institution && header.to === row.peer
      && header.issued === row.created && header.expires === row.expires, '送件引用与密封件不符');
    if (row.offer_count > 0) {
      offered++;
    }
    integrity((row.offer_count === 0) === (row.offered_at === null), '送件取出次数与时间不符');
    const grant = authority.requireGrant(row.grant_id, 'out');
    const report = db.one('SELECT referral,subject FROM reports WHERE report=? AND version=?', row.report, row.version);
    integrity(grant.peer === row.peer && report?.referral === grant.referral && report.subject === grant.subject,
      '送件关联病例与本地许可不符');
    if (row.receipt !== null) {
      const body = checkReceipt(parse(row.receipt), authority.peer(row.peer, false), identity);
      integrity(body.message === row.message && body.packetHash === row.packet_hash && row.offer_count > 0,
        '送达回执并非当前送件的已取出密文');
      const state = ['APPLIED', 'ALREADY_CURRENT'].includes(body.outcome) ? 'DELIVERED' : body.outcome;
      integrity(row.state === state || (state === 'DEFERRED' && row.state === 'STOPPED'),
        '回执结果与送件状态不符');
    } else {
      integrity(['READY', 'OFFERED', 'STOPPED'].includes(row.state), '送件终态缺少回执');
    }
    if (row.stop_reason !== null) {
      stopped++;
    }
    if (row.state === 'DELIVERED') {
      delivered++;
    }
  }
  return { outgoing, offered, stopped, delivered };
}

function reconcileIncoming(db, authority, identity) {
  let incoming = 0;
  let deferred = 0;
  let applied = 0;
  for (const row of db.all('SELECT * FROM incoming')) {
    incoming++;
    const body = checkReceipt(parse(row.receipt), publicCard(identity), authority.peer(row.peer, false));
    integrity(body.message === row.message && body.packetHash === row.packet_hash
      && body.outcome === row.outcome && body.reason === row.reason && body.time === row.last_attempt,
    '收件回执与收件记录不符');
    if (row.outcome === 'DEFERRED') {
      deferred++;
      integrity(row.packet !== null && hash(parse(row.packet)) === row.packet_hash, '待重审密文已丢失或损坏');
      const header = checkEnvelope(parse(row.packet), authority.peer(row.peer, false), identity.institution);
      integrity(header.message === row.message && header.expires === row.expires, '待重审密封件的送件身份不符');
    } else {
      integrity(row.packet === null, '终态收件不应继续保留待重审密文');
    }
    const report = db.one('SELECT COUNT(*) AS total FROM received_reports WHERE peer=? AND source_message=?',
      row.peer, row.message);
    if (row.outcome === 'APPLIED') {
      if (report.total === 0) {
        // 灾后丢失的正式收件：原回执保留为历史事实。报告版本或由恢复送件接续，
        // 或在恢复条目中留下明确的不可恢复终局（授权不足等），二者均须可查。
        const recoveryItem = db.one(`SELECT item_state FROM recovery_items
          WHERE original_message=? ORDER BY rowid LIMIT 1`, row.message);
        const acceptable = ['APPLIED', 'ALREADY_CURRENT', 'REJECTED', 'INTACT', 'CONFLICT'];
        integrity(recoveryItem && acceptable.includes(recoveryItem.item_state),
          '正式收取回执缺少报告版本且无恢复接续或不可恢复凭据');
      } else {
        integrity(report.total === 1, '正式收取回执缺少唯一的报告版本');
        applied++;
      }
    } else {
      integrity(report.total === 0, '非正式应用收件关联了正式报告');
    }
  }
  const recovered = db.one("SELECT COUNT(*) AS total FROM recovery_shipments WHERE direction='in' AND state='DELIVERED'");
  return { incoming, deferred, applied, recoveredApplied: recovered.total };
}

function verifyReportChains(rows, received) {
  let previous;
  for (const row of rows) {
    const report = {
      report: row.report,
      version: row.version,
      referral: row.referral,
      subject: row.subject,
      content: parse(row.content),
      previous: row.previous,
      signedAt: row.signed_at,
      issuer: row.issuer,
    };
    integrity(hash(report) === row.content_hash, '报告内容摘要不符');
    const same = previous && previous.report === row.report && (!received || previous.peer === row.peer);
    if (same) {
      integrity(row.version === previous.version + 1 && row.previous === previous.content_hash
        && row.referral === previous.referral && row.subject === previous.subject
        && row.signed_at >= previous.signed_at, '报告修订链不连续');
    } else {
      integrity(row.version === 1 && row.previous === null, '报告修订链缺少起点');
    }
    previous = row;
  }
  return rows.length;
}

function reconcileRecovery(db, authority, identity) {
  let sessions = 0;
  let items = 0;
  let shipments = 0;
  for (const session of db.all('SELECT * FROM recovery_sessions ORDER BY request_id')) {
    sessions++;
    const peerCard = authority.peer(session.peer, false);
    const ownCard = selfCard(identity);
    const signedRequest = parse(session.request);
    const requestBody = verifyDocument(signedRequest, recoveryProtocols.request,
      session.direction === 'out' ? ownCard : peerCard);
    if (session.direction === 'out') {
      integrity(requestBody.from === identity.institution && requestBody.to === session.peer,
        '灾后对账请求机构绑定不符');
      if (session.evidence !== null) {
        const evidence = verifyDocument(parse(session.evidence), recoveryProtocols.evidence, peerCard);
        integrity(evidence.requestId === session.request_id && evidence.referral === session.referral
          && evidence.subject === session.subject, '灾后证据范围与会话不符');
      }
      if (session.claim !== null) {
        const claim = verifyDocument(parse(session.claim), recoveryProtocols.claim, ownCard);
        integrity(claim.requestId === session.request_id && claim.to === session.peer, '灾后补领声明与会话不符');
      }
      if (session.result !== null) {
        const result = verifyDocument(parse(session.result), recoveryProtocols.result, peerCard);
        integrity(result.requestId === session.request_id && result.to === identity.institution,
          '灾后补领处理结果与会话不符');
      }
    } else {
      integrity(requestBody.from === session.peer && requestBody.to === identity.institution,
        '灾后对账请求机构绑定不符');
      const evidence = verifyDocument(parse(session.evidence), recoveryProtocols.evidence, ownCard);
      integrity(evidence.requestId === session.request_id, '灾后证据编号与会话不符');
      if (session.claim !== null) {
        const claim = verifyDocument(parse(session.claim), recoveryProtocols.claim, peerCard);
        integrity(claim.requestId === session.request_id && claim.from === session.peer, '灾后补领声明与会话不符');
      }
      if (session.result !== null) {
        const result = verifyDocument(parse(session.result), recoveryProtocols.result, ownCard);
        integrity(result.requestId === session.request_id && result.from === identity.institution,
          '灾后补领处理结果与会话不符');
      }
    }
  }
  const itemStates = new Set([
    'MISSING', 'INTACT', 'CONFLICT', 'CLAIMED', 'SHIPPED', 'APPLIED',
    'ALREADY_CURRENT', 'DEFERRED', 'REJECTED',
  ]);
  for (const row of db.all('SELECT * FROM recovery_items ORDER BY request_id,report,version')) {
    items++;
    integrity(itemStates.has(row.item_state), '灾后恢复条目状态无效');
    const session = db.one('SELECT * FROM recovery_sessions WHERE request_id=?', row.request_id);
    integrity(session && session.peer, '灾后恢复条目缺少会话');
    if (row.evidence !== null) {
      const entry = parse(row.evidence);
      integrity(entry.report === row.report && entry.version === row.version, '灾后证据条目与登记不符');
    }
    if (row.source_message !== null) {
      const shipment = db.one('SELECT * FROM recovery_shipments WHERE message=?', row.source_message);
      integrity(shipment && shipment.request_id === row.request_id && shipment.report === row.report
        && shipment.version === row.version, '恢复条目缺少对应恢复送件');
      const expected = shipment.state === 'DELIVERED'
        ? ['APPLIED', 'ALREADY_CURRENT', 'DEFERRED']
        : shipment.state === 'REJECTED' ? ['REJECTED']
          : shipment.state === 'DEFERRED' ? ['DEFERRED', 'CLAIMED', 'SHIPPED']
            : ['SHIPPED', 'CLAIMED', 'APPLIED', 'ALREADY_CURRENT', 'DEFERRED'];
      integrity(expected.includes(row.item_state), '恢复条目终局与恢复送件状态不一致');
    } else if (['APPLIED', 'ALREADY_CURRENT', 'DEFERRED'].includes(row.item_state)) {
      integrity(false, '已应用的恢复条目缺少恢复送件凭据');
    }
  }
  for (const row of db.all('SELECT * FROM recovery_shipments ORDER BY message')) {
    shipments++;
    const packet = parse(row.packet);
    const sender = row.direction === 'out' ? selfCard(identity) : authority.peer(row.peer, false);
    const recipientCard = row.direction === 'out' ? authority.peer(row.peer, false) : selfCard(identity);
    const header = checkEnvelope(packet, sender, recipientCard.institution);
    integrity(hash(packet) === row.packet_hash && header.message === row.message
      && header.from === sender.institution && header.to === recipientCard.institution
      && header.issued === row.created && header.expires === row.expires, '恢复送件引用与密封件不符');
    integrity((row.offer_count === 0) === (row.offered_at === null), '恢复送件取出次数与时间不符');
    const session = db.one('SELECT * FROM recovery_sessions WHERE request_id=?', row.request_id);
    integrity(session && session.peer === row.peer, '恢复送件缺少对账会话');
    if (row.receipt !== null) {
      const body = checkReceipt(parse(row.receipt), recipientCard, sender);
      integrity(body.message === row.message && body.packetHash === row.packet_hash
        && (row.direction === 'in' || row.offer_count > 0), '恢复回执并非当前恢复送件的密文');
      const state = ['APPLIED', 'ALREADY_CURRENT'].includes(body.outcome) ? 'DELIVERED' : body.outcome;
      integrity(row.state === state || (state === 'DEFERRED' && row.state === 'STOPPED'),
        '恢复回执结果与恢复送件状态不符');
    } else {
      integrity(['READY', 'OFFERED', 'STOPPED', 'DEFERRED'].includes(row.state), '恢复送件终态缺少回执');
    }
    let boundReferral;
    let boundSubject;
    if (row.direction === 'out') {
      const source = db.one('SELECT referral,subject FROM reports WHERE report=? AND version=?',
        row.report, row.version);
      boundReferral = source?.referral;
      boundSubject = source?.subject;
    } else {
      const received = db.one('SELECT referral,subject FROM received_reports WHERE peer=? AND report=? AND version=?',
        row.peer, row.report, row.version);
      boundReferral = received?.referral;
      boundSubject = received?.subject;
    }
    integrity(boundReferral === session.referral && boundSubject === session.subject,
      '恢复送件关联病例与对账会话不符');
  }
  return { sessions, items, shipments };
}

function selfCard(identity) {
  return publicCard(identity);
}

export function reconcile(db, authority, identity) {
  return db.read(() => {
    const audit = db.verifyAudit();
    const send = reconcileOutgoing(db, authority, identity);
    const receive = reconcileIncoming(db, authority, identity);
    const issuedVersions = verifyReportChains(db.all('SELECT * FROM reports ORDER BY report,version'), false);
    const receivedVersions = verifyReportChains(db.all('SELECT * FROM received_reports ORDER BY peer,report,version'), true);
    for (const grant of authority.listGrants()) {
      if (grant.direction === 'out') {
        const count = db.one(`SELECT
          (SELECT COUNT(*) FROM outgoing WHERE grant_id=?)
          + (SELECT COUNT(*) FROM recovery_shipments WHERE direction='out' AND grant_id=?) AS total`,
        grant.id, grant.id);
        integrity(count.total === grant.used, '发送许可计数与密封记录不一致');
      } else {
        const count = db.one('SELECT COUNT(*) AS total FROM received_reports WHERE grant_id=?', grant.id);
        const recoveredUnderGrant = db.one(`SELECT COUNT(*) AS total FROM recovery_shipments
          WHERE direction='in' AND grant_id=?`, grant.id);
        const recoverySession = db.one(`SELECT COUNT(*) AS total FROM recovery_sessions
          WHERE direction='out' AND grant_id=?`, grant.id);
        if (recoveredUnderGrant.total > 0 || recoverySession.total > 0) {
          // 灾后恢复会对同一报告版本再次消耗接收额度；被拒绝的恢复不产生正式收取。
          // 现存正式收取数不超过累计消耗即一致。
          integrity(count.total <= grant.used, '接收许可计数与正式收取记录不一致');
        } else {
          integrity(count.total === grant.used, '接收许可计数与正式收取记录不一致');
        }
      }
    }
    for (const row of db.all('SELECT peer,grant_id,referral,subject,source_message FROM received_reports')) {
      const grant = authority.requireGrant(row.grant_id, 'in');
      integrity(grant.peer === row.peer && grant.referral === row.referral && grant.subject === row.subject,
        '正式收取关联许可范围不一致');
      const normalSource = db.one('SELECT 1 FROM incoming WHERE peer=? AND message=?', row.peer, row.source_message);
      const recoverySource = db.one('SELECT 1 FROM recovery_shipments WHERE direction=? AND peer=? AND message=?',
        'in', row.peer, row.source_message);
      integrity(normalSource || recoverySource, '正式收取缺少对应的收件或恢复送件凭据');
    }
    integrity(receivedVersions === receive.applied + receive.recoveredApplied,
      '正式报告版本与有效收取次数不符');
    const recovery = reconcileRecovery(db, authority, identity);
    return { audit, send, receive, issuedVersions, receivedVersions, recovery };
  });
}
