"use strict";exports.ids=["uav"],exports.modules={cx(e,r,i){i.N(r),i.d(r,{layer:()=>V,layerMigrations:()=>P,layerStorage:()=>w,layerWith:()=>G,make:()=>v,makeEncoded:()=>W,makeEncodedStorage:()=>X,migrations:()=>B});var t=i.r("Ef"),s=i.r("WV"),d=i.r("hr"),a=i.r("iI"),l=i.r("xFE"),E=i.r("gL"),n=i.r("i29"),T=i.r("jmH"),o=i.r("j7"),N=i.r("Pfp");let p="~effect/sql/SqlError",_="~effect/sql/SqlError/Reason",I={cause:N.Defect(),message:N.optional(N.String),operation:N.optional(N.String)};class R extends(N.TaggedError("effect/sql/SqlError/ConnectionError"))("ConnectionError",I){[_]=_;get isRetryable(){return!0}}class u extends(N.TaggedError("effect/sql/SqlError/AuthenticationError"))("AuthenticationError",I){[_]=_;get isRetryable(){return!1}}class y extends(N.TaggedError("effect/sql/SqlError/AuthorizationError"))("AuthorizationError",I){[_]=_;get isRetryable(){return!1}}class $ extends(N.TaggedError("effect/sql/SqlError/SqlSyntaxError"))("SqlSyntaxError",I){[_]=_;get isRetryable(){return!1}}let c={...I,constraint:N.String};class O extends(N.TaggedError("effect/sql/SqlError/UniqueViolation"))("UniqueViolation",c){[_]=_;get isRetryable(){return!1}}class A extends(N.TaggedError("effect/sql/SqlError/ConstraintError"))("ConstraintError",I){[_]=_;get isRetryable(){return!1}}class S extends(N.TaggedError("effect/sql/SqlError/DeadlockError"))("DeadlockError",I){[_]=_;get isRetryable(){return!0}}class m extends(N.TaggedError("effect/sql/SqlError/SerializationError"))("SerializationError",I){[_]=_;get isRetryable(){return!0}}class L extends(N.TaggedError("effect/sql/SqlError/LockTimeoutError"))("LockTimeoutError",I){[_]=_;get isRetryable(){return!0}}class g extends(N.TaggedError("effect/sql/SqlError/StatementTimeoutError"))("StatementTimeoutError",I){[_]=_;get isRetryable(){return!0}}class q extends(N.TaggedError("effect/sql/SqlError/UnknownError"))("UnknownError",I){[_]=_;get isRetryable(){return!1}}let D=N.Union([R,u,y,$,O,A,S,m,L,g,q]);class h extends(N.TaggedError("effect/sql/SqlError"))("SqlError",{reason:D}){[p]=p;cause=this.reason;get message(){return this.reason.message||this.reason._tag}get isRetryable(){return this.reason.isRetryable}}let U=e=>o.hasProperty(e,p);N.Natural,N.Natural;var C=i.r("I4P"),f=i.r("ho"),F=i.r("gq6"),k=i.r("ja"),M=i.r("f2k");let H=d.withTracerEnabled(!1),W=e=>d.andThen(x(e),X(e)),X=d.fnUntraced(function*(e){let r=(yield*T.W).withoutTransforms(),i=yield*s.Digest,l=e?.prefix??"cluster",n=e=>`${l}_${e}`,o=r.literal(String(b.Request)),N=r.literal(String(b.AckChunk)),p=r.literal(String(b.Interrupt)),_=r.literal(String(Y.WithExit)),I=n("messages"),R=r(I),u=n("replies"),y=r(u),$=new TextEncoder,c=e=>e.length<=255?d.succeed(e):i.digestHex(s.sha256,$.encode(e)),O=r.onDialectOrElse({mssql:()=>!0,mysql:()=>!0,pg:()=>!0,orElse:()=>!1}),A=e=>!O&&e.length>255,S=(e,r,i)=>{switch(e._tag){case"Request":return{id:e.requestId,message_id:r,shard_id:k.toString(e.address.shardId),entity_type:e.address.entityType,entity_id:e.address.entityId,kind:b.Request,tag:e.tag,payload:JSON.stringify(e.payload),headers:JSON.stringify(e.headers),trace_id:e.traceId??null,span_id:e.spanId??null,sampled:void 0===e.sampled?null:m?e.sampled:+!!e.sampled,request_id:e.requestId,reply_id:null,deliver_at:i};case"AckChunk":return{id:e.id,message_id:r,shard_id:k.toString(e.address.shardId),entity_type:e.address.entityType,entity_id:e.address.entityId,kind:b.AckChunk,tag:null,payload:null,headers:null,trace_id:null,span_id:null,sampled:null,request_id:e.requestId,reply_id:e.replyId,deliver_at:i};case"Interrupt":return{id:e.id,message_id:r,shard_id:k.toString(e.address.shardId),entity_type:e.address.entityType,entity_id:e.address.entityId,kind:b.Interrupt,payload:null,tag:null,headers:null,trace_id:null,span_id:null,sampled:null,request_id:e.requestId,reply_id:null,deliver_at:i}}},m=r.onDialectOrElse({mssql:()=>!1,sqlite:()=>!1,orElse:()=>!0}),L=e=>{switch(Number(e.kind)){case 0:return{envelope:{_tag:"Request",requestId:String(e.id),address:{shardId:k.fromStringEncoded(e.shard_id),entityType:e.entity_type,entityId:e.entity_id},tag:e.tag,payload:JSON.parse(e.payload),headers:JSON.parse(e.headers),...e.trace_id?{traceId:e.trace_id,spanId:e.span_id,sampled:!!e.sampled}:void 0},lastSentReply:e.reply_reply_id?E.some({_tag:"Chunk",id:String(e.reply_reply_id),requestId:String(e.request_id),sequence:Number(e.reply_sequence),values:JSON.parse(e.reply_payload)}):E.none()};case 1:return{envelope:{_tag:"AckChunk",id:String(e.id),requestId:String(e.request_id),replyId:String(e.reply_id),address:{shardId:k.fromStringEncoded(e.shard_id),entityType:e.entity_type,entityId:e.entity_id}},lastSentReply:E.none()};case 2:return{envelope:{_tag:"Interrupt",id:String(e.id),requestId:String(e.request_id),address:{shardId:k.fromStringEncoded(e.shard_id),entityType:e.entity_type,entityId:e.entity_id}},lastSentReply:E.none()}}},g=r.literal(m?"FALSE":"0"),D=r.literal(m?"TRUE":"1"),W=r.onDialectOrElse({sqlite:()=>!0,orElse:()=>!1}),X=(e,r)=>W?`CAST(${e} AS TEXT) AS ${r}`:`${e} AS ${r}`,v="r.kind as reply_kind, r.payload as reply_payload, r.sequence as reply_sequence",B=W?`${X("m.id","id")}, m.message_id, m.shard_id, m.entity_type, m.entity_id, m.kind, m.tag, m.payload, m.headers, m.trace_id, m.span_id, m.sampled, m.processed, ${X("m.request_id","request_id")}, ${X("m.reply_id","reply_id")}, ${X("m.last_reply_id","last_reply_id")}, m.last_read, m.deliver_at`:"m.*",x=r.literal(X("id","id")),P=r.literal(`${X("id","id")}, kind, ${X("request_id","request_id")}, payload, sequence`),w=r.literal(`${X("m.id","id")}, ${X("r.id","reply_id")}, ${v}`),G=r.literal(`${B}, ${X("r.id","reply_reply_id")}, ${v}`),V=r.literal(""),j=(e,i=V)=>r`
      SELECT ${w}
      FROM ${R} m
      LEFT JOIN ${y} r ON r.id = m.last_reply_id
      WHERE m.message_id = ${e}
      ${i}
    `,K=(e,r)=>(i,t)=>{let s=a=>d.flatMap(e(i,t),e=>e?d.succeed([]):d.flatMap(j(t,r),e=>e.length>0?d.succeed(e):a<3?s(a+1):d.fail(new h({reason:new q({cause:void 0,message:`Message ${t} conflicted with a row that was deleted before it could be read`,operation:"saveEnvelope"})}))));return s(1)},Q=r.onDialectOrElse({pg:()=>K(e=>d.map(r`
            INSERT INTO ${R} ${r.insert(e)}
            ON CONFLICT (message_id) DO NOTHING
            RETURNING id
          `,e=>e.length>0)),mysql:()=>K(e=>d.map(r`INSERT IGNORE INTO ${R} ${r.insert(e)}`.raw,e=>e.affectedRows>0),r.literal("LOCK IN SHARE MODE")),mssql:()=>K((e,i)=>d.map(r`
            MERGE ${R} WITH (HOLDLOCK) AS target
            USING (SELECT ${i} as message_id) AS source
            ON target.message_id = source.message_id
            WHEN NOT MATCHED THEN
              INSERT ${r.insert(e)}
            OUTPUT inserted.id;
          `,e=>e.length>0)),orElse:()=>(e,i)=>j(i).pipe(d.tap(r`INSERT OR IGNORE INTO ${R} ${r.insert(e)}`),r.withTransaction,d.retry({times:3}))}),z=r.onDialectOrElse({mssql:()=>r.literal("DATEADD(MINUTE, -10, GETDATE())"),mysql:()=>r.literal("NOW() - INTERVAL 10 MINUTE"),pg:()=>r.literal("NOW() - INTERVAL '10 minutes'"),orElse:()=>r.literal("DATETIME('now', '-10 minute')")}),Z=r.onDialectOrElse({pg:()=>"NOW()",mysql:()=>"NOW()",mssql:()=>"GETDATE()",orElse:()=>"CURRENT_TIMESTAMP"}),ee=r.literal(Z),er=r.onDialectOrElse({mssql:()=>e=>`N'${e}'`,orElse:()=>e=>`'${e}'`}),ei=r.onDialectOrElse({mssql:()=>r.literal(""),sqlite:()=>r.literal(""),orElse:()=>r.literal("FOR UPDATE")}),et=r.onDialectOrElse({mssql:()=>r.literal("WITH (UPDLOCK)"),orElse:()=>r.literal("")}),es=r.onDialectOrElse({mssql:()=>r.literal("WITH (UPDLOCK, READPAST, REPEATABLEREAD)"),orElse:()=>r.literal("")}),ed=r.onDialectOrElse({mssql:()=>r.literal(""),sqlite:()=>r.literal(""),orElse:()=>r.literal("FOR UPDATE SKIP LOCKED")}),ea=(e,i=V)=>r`SELECT 1 FROM ${R} ${et} WHERE id = ${e} ${i} ${ei}`,el=r.onDialectOrElse({mssql:()=>e=>r`
        UPDATE m SET processed = ${D}
        FROM ${R} m WITH (INDEX(${r(I+"_request_id_idx")}))
        WHERE m.processed = ${g} AND m.request_id = ${e} AND m.kind = ${N}
      `,orElse:()=>e=>r`
        UPDATE ${R} SET processed = ${D}
        WHERE processed = ${g} AND request_id = ${e} AND kind = ${N}
      `}),eE=r.onDialectOrElse({mssql:()=>e=>d.andThen(r`
          DELETE r FROM ${y} r WITH (INDEX(${r(u+"_request_lookup_idx")}))
          WHERE r.request_id IN (${e})
        `,r`
          DELETE m FROM ${R} m WITH (INDEX(${r(I+"_request_id_idx")}))
          WHERE m.request_id IN (${e})
        `),mysql:()=>e=>d.andThen(r`
          DELETE /*+ INDEX(${y} ${r(u+"_request_lookup_idx")}) */
          FROM ${y} WHERE request_id IN (${e})
        `,r`
          DELETE /*+ INDEX(${R} ${r(I+"_request_id_idx")}) */
          FROM ${R} WHERE request_id IN (${e})
        `),orElse:()=>e=>d.andThen(r`DELETE FROM ${y} WHERE request_id IN (${e})`,r`DELETE FROM ${R} WHERE request_id IN (${e})`)}),en=r.onDialectOrElse({mysql:()=>d.provideService(T.U,"SET TRANSACTION ISOLATION LEVEL READ COMMITTED"),orElse:()=>a.identity}),eT=r.onDialectOrElse({mysql:()=>(e,i)=>d.flatMap(r`
          SELECT id FROM ${R} WHERE ${e} ORDER BY last_reply_id ASC ${eo(i)}
        `,i=>0===i.length?d.succeed(i):r`
            SELECT id FROM ${R} FORCE INDEX (id)
            WHERE id IN (${r.literal(i.map(e=>String(e.id)).join(","))}) AND ${e}
            FOR UPDATE SKIP LOCKED
          `),orElse:()=>(e,i)=>r`
        SELECT ${x} FROM ${R} ${es}
        WHERE ${e}
        ORDER BY last_reply_id ASC
        ${eo(i)}
        ${ed}
      `}),eo=r.onDialectOrElse({mssql:()=>e=>r.literal(`OFFSET 0 ROWS FETCH NEXT ${Math.floor(e)} ROWS ONLY`),orElse:()=>e=>r.literal(`LIMIT ${Math.floor(e)}`)}),eN=e=>{let r=new Map;for(let i of e){let e=i.shardId.toString(),t=r.get(e);void 0===t&&r.set(e,t=new Map);let s=t.get(i.entityType);void 0===s?t.set(i.entityType,[i]):s.push(i)}return Array.from(r,([e,r])=>Array.from(r,([r,i])=>({shardId:e,entityType:r,addresses:i}))).flat()},ep=r.onDialectOrElse({pg:()=>(e,i,t)=>r`
        WITH messages AS (
          UPDATE ${R} m
          SET last_read = ${ee}
          FROM (
            SELECT m.*
            FROM ${R} m
            WHERE m.shard_id IN (${r.literal(e.map(er).join(","))})
            ${t.addressFilter}
            AND NOT EXISTS (
              SELECT 1 FROM ${y}
              WHERE request_id = m.request_id
              AND (kind = ${_} OR acked = ${g})
            )
            AND m.processed = ${g}
            AND (m.last_read IS NULL OR m.last_read < ${z})
            AND (m.deliver_at IS NULL OR m.deliver_at <= ${r.literal(String(i))})
            ORDER BY m.rowid ASC
            ${t.limit}
            FOR UPDATE
          ) AS ids
          LEFT JOIN ${y} r ON r.id = ids.last_reply_id
          WHERE m.id = ids.id
          RETURNING ids.*, r.id as reply_reply_id, r.kind as reply_kind, r.payload as reply_payload, r.sequence as reply_sequence
        )
        SELECT * FROM messages ORDER BY rowid ASC
      `,orElse:()=>(e,i,t)=>r`
        SELECT ${G}
        FROM ${R} m ${et}
        LEFT JOIN ${y} r ON r.id = m.last_reply_id
        WHERE m.shard_id IN (${r.literal(e.map(er).join(","))})
        ${t.addressFilter}
        AND NOT EXISTS (
          SELECT 1 FROM ${y}
          WHERE request_id = m.request_id
          AND (kind = ${_} OR acked = ${g})
        )
        AND processed = ${g}
        AND (m.last_read IS NULL OR m.last_read < ${z})
        AND (m.deliver_at IS NULL OR m.deliver_at <= ${r.literal(String(i))})
        ORDER BY m.rowid ASC
        ${t.limit}
        ${ei}
      `.unprepared.pipe(d.tap(e=>0===e.length?d.void:r`
            UPDATE ${R}
            SET last_read = ${ee}
            WHERE id IN (${r.literal(e.map(e=>e.id).join(","))})
          `.unprepared),r.withTransaction)}),e_=r.onDialectOrElse({pg:()=>e=>r`
      WITH messages AS (
        SELECT id FROM ${R}
        WHERE processed = ${g} AND ${e}
        ORDER BY rowid ASC
        FOR UPDATE
      )
      UPDATE ${R}
      SET last_read = NULL
      WHERE id IN (SELECT id FROM messages)
    `,orElse:()=>e=>r`
      UPDATE ${R}
      SET last_read = NULL
      WHERE processed = ${g} AND ${e}
    `});return{saveEnvelope:({deliverAt:e,envelope:i,primaryKey:t})=>d.suspend(()=>{let s;if(null!==t)s=d.flatMap(c(t),r=>{let s=S(i,r,e);return A(t)?d.flatMap(j(t),e=>e.length>0?d.succeed(e):Q(s,r)):Q(s,r)});else{let t=S(i,null,e),a=d.as(r`INSERT INTO ${R} ${r.insert(t)}`.unprepared,[]);s="Request"===i._tag?a:ea(i.requestId).pipe(d.flatMap(e=>0===e.length?d.succeed([]):"Interrupt"===i._tag?a:r`UPDATE ${y} SET acked = ${D} WHERE id = ${i.replyId}`.pipe(d.andThen(el(i.requestId)),d.andThen(a))),r.withTransaction)}return s.pipe(d.map(e=>{if(0===e.length)return F.SaveResultEncoded.Success();let r=e[0],i="bigint"==typeof r.reply_kind?Number(r.reply_kind):r.reply_kind,t=r.reply_id?E.some(i===Y.WithExit?{id:String(r.reply_id),requestId:String(r.id),_tag:"WithExit",exit:JSON.parse(r.reply_payload)}:{id:String(r.reply_id),requestId:String(r.id),_tag:"Chunk",sequence:Number(r.reply_sequence),values:JSON.parse(r.reply_payload)}):E.none();return F.SaveResultEncoded.Duplicate({originalId:M.Snowflake(r.id),lastReceivedReply:t})}))}).pipe(d.provideService(T.X,!0),C.PersistenceError.refail,H),saveReply:e=>d.suspend(()=>{let i={id:e.id,kind:Y[e._tag],request_id:e.requestId,payload:"WithExit"===e._tag?JSON.stringify(e.exit):JSON.stringify(e.values),sequence:"Chunk"===e._tag?e.sequence:null},t="Chunk"===e._tag?r`UPDATE ${R} SET last_reply_id = ${e.id} WHERE id = ${e.requestId}`:r`UPDATE ${R} SET processed = ${D}, last_reply_id = ${e.id} WHERE request_id = ${e.requestId}`;return ea(e.requestId).pipe(d.flatMap(e=>0===e.length?d.void:t.unprepared.pipe(d.andThen(r`INSERT INTO ${y} ${r.insert(i)}`))),r.withTransaction)}).pipe(d.asVoid,C.PersistenceError.refail,H),clearReplies:d.fnUntraced(function*(e,i){let t=String(e),s=i?.expectedReplyId,d=void 0===s?V:r`AND last_reply_id = ${String(s)}`,a=yield*ea(t,d);(void 0===s||0!==a.length)&&(yield*r`DELETE FROM ${y} WHERE request_id = ${t} AND kind = 0`,yield*r`DELETE FROM ${R} WHERE request_id = ${t} AND kind = ${p} ${d}`,yield*r`UPDATE ${R} SET processed = ${g}, last_reply_id = NULL, last_read = NULL
          WHERE request_id = ${t} ${d}`)},r.withTransaction,C.PersistenceError.refail,H),requestIdForPrimaryKey:e=>c(e).pipe(d.flatMap(e=>r`SELECT ${x} FROM ${R} WHERE message_id = ${e}`),d.flatMap(i=>0===i.length&&A(e)?r`SELECT ${x} FROM ${R} WHERE message_id = ${e}`:d.succeed(i)),d.map(e=>E.map(E.fromNullishOr(e[0]?.id),M.Snowflake)),d.provideService(T.X,!0),C.PersistenceError.refail,H),repliesFor:e=>r`
        SELECT ${P}
        FROM ${y}
        WHERE request_id IN (${r.literal(e.join(","))})
        AND (
          kind = ${_}
          OR (
            kind IS NULL
            AND acked = ${g}
          )
        )
        ORDER BY rowid ASC
      `.unprepared.pipe(d.provideService(T.X,!0),d.map(t.map(J)),C.PersistenceError.refail,H),requestsForAddress:({address:e,tag:i})=>r`
        SELECT ${r.literal(B)}
        FROM ${R} m
        WHERE m.entity_type = ${e.entityType}
        AND m.entity_id = ${e.entityId}
        AND m.tag = ${i}
        AND m.kind = ${o}
      `.pipe(d.map(r=>r.filter(r=>r.entity_type===e.entityType&&r.entity_id===e.entityId&&r.tag===i).map(e=>L(e).envelope)),d.provideService(T.X,!0),C.PersistenceError.refail,H),repliesForUnfiltered:e=>r`
        SELECT ${P}
        FROM ${y}
        WHERE request_id IN (${r.literal(e.join(","))})
        ORDER BY rowid ASC
      `.unprepared.pipe(d.provideService(T.X,!0),d.map(t.map(J)),C.PersistenceError.refail,H),unprocessedMessages:d.fnUntraced(function*(e,i,t){let s=yield*t?.addresses?.length===0?d.succeed([]):ep(e,i,{addressFilter:t?.addresses!==void 0?r`AND (${r.or(eN(t.addresses).map(e=>r.and([r`m.shard_id = ${e.shardId}`,r`m.entity_type = ${e.entityType}`,r.in("m.entity_id",e.addresses.map(e=>e.entityId))])))})`:V,limit:t?.limit!==void 0?eo(t.limit):V});if(0===s.length)return[];let a=Array(s.length),l=Array(s.length);for(let e=0;e<s.length;e++)a[e]=L(s[e]),l[e]=String(s[e].id);return a},d.provideService(T.X,!0),C.PersistenceError.refail,H),unprocessedMessagesById(e,i){let s=Array.from(e,e=>String(e));return r`
        SELECT ${G}
        FROM ${R} m
        LEFT JOIN ${y} r ON r.id = m.last_reply_id
        WHERE m.id IN (${r.literal(s.join(","))})
        AND NOT EXISTS (
          SELECT 1 FROM ${y}
          WHERE request_id = m.request_id
          AND (kind = ${_} OR acked = ${g})
        )
        AND m.processed = ${g}
        AND (m.deliver_at IS NULL OR m.deliver_at <= ${r.literal(String(i))})
        ORDER BY m.rowid ASC
      `.unprepared.pipe(d.map(t.map(L)),d.provideService(T.X,!0),C.PersistenceError.refail,H)},resetRequests:e=>0===e.length?d.void:r`
        UPDATE ${R}
        SET last_read = NULL
        WHERE processed = ${g}
        AND ${r.in("id",e.map(String))}
        `.pipe(d.asVoid,C.PersistenceError.refail,H),resetAddresses:e=>0===e.length?d.void:e_(r`(${r.or(eN(e).map(e=>r.and([r`shard_id = ${e.shardId}`,r`entity_type = ${e.entityType}`,r.in("entity_id",e.addresses.map(e=>e.entityId))])))})`).pipe(d.asVoid,C.PersistenceError.refail,H),clearAddress:e=>r`
        DELETE FROM ${y}
        WHERE request_id IN (
          SELECT id FROM ${R}
          WHERE entity_type = ${e.entityType}
          AND entity_id = ${e.entityId}
        )
      `.pipe(d.andThen(r`
            DELETE FROM ${R}
            WHERE entity_type = ${e.entityType}
            AND entity_id = ${e.entityId}
          `),r.withTransaction,d.asVoid,C.PersistenceError.refail,H),deleteProcessed:d.fnUntraced(function*({completedBefore:e,entityType:i,limit:t}){if(!(e>M.constEpochMillis-0x20000000000))return 0;let s=M.make({timestamp:Math.min(Math.ceil(e),M.constEpochMillis+0x20000000000),machineId:f.make(0),sequence:0}),d=yield*eT(r`
            entity_type = ${i}
            AND kind = ${o}
            AND processed = ${D}
            AND last_reply_id < ${r.literal(String(s))}
          `,t);if(0===d.length)return 0;let a=r.literal(d.map(e=>String(e.id)).join(","));return yield*eE(a),d.length},r.withTransaction,en,d.provideService(T.X,!0),C.PersistenceError.refail,H),resetShards:e=>e_(r`shard_id IN (${r.literal(e.map(er).join(","))})`).pipe(d.asVoid,C.PersistenceError.refail,H),withTransaction:e=>r.withTransaction(e).pipe(d.catchIf(U,d.die))}},H),v=e=>d.flatMap(W(e),F.makeEncoded),B=e=>{let r=e?.prefix??"cluster",i=e=>`${r}_${e}`,t=i("messages"),s=i("replies"),a=d.fnUntraced(function*(e,r,i=r){let s=(yield*T.W).withoutTransforms(),a=s(t),l=`${t}_${e}`,E=s.literal(r);yield*s.onDialectOrElse({mssql:()=>s`
          IF NOT EXISTS (SELECT * FROM sys.indexes WHERE name = ${l} AND object_id = OBJECT_ID(${t}))
          CREATE INDEX ${s(l)} ON ${a} (${E})
        `,mysql:()=>s`
          SELECT 1 FROM information_schema.statistics
          WHERE table_schema = DATABASE() AND table_name = ${t} AND index_name = ${l}
        `.pipe(d.flatMap(e=>e.length>0?d.void:s`CREATE INDEX ${s(l)} ON ${a} (${s.literal(i)})`.unprepared)),orElse:()=>s`CREATE INDEX IF NOT EXISTS ${s(l)} ON ${a} (${E})`})});return n.i({"0001_create_tables":d.gen(function*(){let e=(yield*T.W).withoutTransforms(),r=e(t),i=e(s);yield*e.onDialectOrElse({mssql:()=>e`
            IF OBJECT_ID(N'${r}', N'U') IS NULL
            CREATE TABLE ${r} (
              id BIGINT PRIMARY KEY,
              rowid BIGINT IDENTITY(1,1),
              message_id VARCHAR(255),
              shard_id VARCHAR(50) NOT NULL,
              entity_type VARCHAR(150) NOT NULL,
              entity_id VARCHAR(255) NOT NULL,
              kind INT NOT NULL,
              tag VARCHAR(50),
              payload NVARCHAR(MAX),
              headers NVARCHAR(MAX),
              trace_id VARCHAR(32),
              span_id VARCHAR(16),
              sampled BIT,
              processed BIT NOT NULL DEFAULT 0,
              request_id BIGINT NOT NULL,
              reply_id BIGINT,
              last_reply_id BIGINT,
              last_read DATETIME,
              deliver_at BIGINT,
              INDEX ${e(t+"_message_id_idx")} UNIQUE (message_id) WHERE message_id IS NOT NULL
            )
          `,mysql:()=>e`
            CREATE TABLE IF NOT EXISTS ${r} (
              id BIGINT NOT NULL,
              rowid BIGINT NOT NULL AUTO_INCREMENT PRIMARY KEY,
              message_id VARCHAR(255),
              shard_id VARCHAR(50) NOT NULL,
              entity_type VARCHAR(150) NOT NULL,
              entity_id VARCHAR(255) NOT NULL,
              kind INT NOT NULL,
              tag VARCHAR(50),
              payload TEXT,
              headers TEXT,
              trace_id VARCHAR(32),
              span_id VARCHAR(16),
              sampled BOOLEAN,
              processed BOOLEAN NOT NULL DEFAULT FALSE,
              request_id BIGINT NOT NULL,
              reply_id BIGINT,
              last_reply_id BIGINT,
              last_read DATETIME,
              deliver_at BIGINT,
              UNIQUE (id),
              UNIQUE (message_id)
            )
          `,pg:()=>e`
            CREATE TABLE IF NOT EXISTS ${r} (
              id BIGINT PRIMARY KEY,
              rowid BIGSERIAL,
              message_id VARCHAR(255),
              shard_id VARCHAR(50) NOT NULL,
              entity_type VARCHAR(150) NOT NULL,
              entity_id VARCHAR(255) NOT NULL,
              kind INT NOT NULL,
              tag VARCHAR(50),
              payload TEXT,
              headers TEXT,
              trace_id VARCHAR(32),
              span_id VARCHAR(16),
              sampled BOOLEAN,
              processed BOOLEAN NOT NULL DEFAULT FALSE,
              request_id BIGINT NOT NULL,
              reply_id BIGINT,
              last_reply_id BIGINT,
              last_read TIMESTAMP,
              deliver_at BIGINT,
              UNIQUE (message_id)
            )
          `,orElse:()=>e`
            CREATE TABLE IF NOT EXISTS ${r} (
              id INTEGER PRIMARY KEY,
              message_id TEXT,
              shard_id TEXT NOT NULL,
              entity_type TEXT NOT NULL,
              entity_id TEXT NOT NULL,
              kind INTEGER NOT NULL,
              tag TEXT,
              payload TEXT,
              headers TEXT,
              trace_id TEXT,
              span_id TEXT,
              sampled BOOLEAN,
              processed BOOLEAN NOT NULL DEFAULT FALSE,
              request_id INTEGER NOT NULL,
              reply_id INTEGER,
              last_reply_id INTEGER,
              last_read TEXT,
              deliver_at INTEGER,
              UNIQUE (message_id)
            )
          `});let a=`${t}_shard_idx`,l=`${t}_request_id_idx`;yield*e.onDialectOrElse({mssql:()=>e`
            IF NOT EXISTS (SELECT * FROM sys.indexes WHERE name = ${a} AND object_id = OBJECT_ID(${t}))
            CREATE INDEX ${e(a)} 
            ON ${r} (shard_id, processed, last_read, deliver_at);

            IF NOT EXISTS (SELECT * FROM sys.indexes WHERE name = ${l} AND object_id = OBJECT_ID(${t}))
            CREATE INDEX ${e(l)}
            ON ${r} (request_id);
          `,mysql:()=>e`
            CREATE INDEX ${e(a)}
            ON ${r} (shard_id, processed, last_read, deliver_at);

            CREATE INDEX ${e(l)}
            ON ${r} (request_id);
          `.unprepared.pipe(d.ignore),pg:d.fnUntraced(function*(){yield*e`
              CREATE INDEX IF NOT EXISTS ${e(a)}
              ON ${r} (shard_id, processed, last_read, deliver_at)
            `,yield*e`
              CREATE INDEX IF NOT EXISTS ${e(l)}
              ON ${r} (request_id)
            `}),orElse:()=>d.all([e`
              CREATE INDEX IF NOT EXISTS ${e(a)}
              ON ${r} (shard_id, processed, last_read, deliver_at)
            `,e`
              CREATE INDEX IF NOT EXISTS ${e(l)}
              ON ${r} (request_id)
            `]).pipe(e.withTransaction)}),yield*e.onDialectOrElse({mssql:()=>e`
            IF OBJECT_ID(N'${i}', N'U') IS NULL
            CREATE TABLE ${i} (
              id BIGINT PRIMARY KEY,
              rowid BIGINT IDENTITY(1,1),
              kind INT,
              request_id BIGINT NOT NULL,
              payload NVARCHAR(MAX) NOT NULL,
              sequence INT,
              acked BIT NOT NULL DEFAULT 0,
              INDEX ${e(s+"_one_exit")} UNIQUE (request_id, kind) WHERE kind IS NOT NULL,
              INDEX ${e(s+"_sequence")} UNIQUE (request_id, sequence) WHERE sequence IS NOT NULL
            )
          `,mysql:()=>e`
            CREATE TABLE IF NOT EXISTS ${i} (
              id BIGINT NOT NULL,
              rowid BIGINT AUTO_INCREMENT PRIMARY KEY,
              kind INT,
              request_id BIGINT NOT NULL,
              payload TEXT NOT NULL,
              sequence INT,
              acked BOOLEAN NOT NULL DEFAULT FALSE,
              UNIQUE (id),
              UNIQUE (request_id, kind),
              UNIQUE (request_id, sequence)
            )
          `,pg:()=>e`
            CREATE TABLE IF NOT EXISTS ${i} (
              id BIGINT PRIMARY KEY,
              rowid BIGSERIAL,
              kind INT,
              request_id BIGINT NOT NULL,
              payload TEXT NOT NULL,
              sequence INT,
              acked BOOLEAN NOT NULL DEFAULT FALSE,
              UNIQUE (request_id, kind),
              UNIQUE (request_id, sequence)
            )
          `,orElse:()=>e`
            CREATE TABLE IF NOT EXISTS ${i} (
              id INTEGER PRIMARY KEY,
              kind INTEGER,
              request_id INTEGER NOT NULL,
              payload TEXT NOT NULL,
              sequence INTEGER,
              acked BOOLEAN NOT NULL DEFAULT FALSE,
              UNIQUE (request_id, kind),
              UNIQUE (request_id, sequence)
            )
          `});let E=`${s}_request_lookup_idx`;yield*e.onDialectOrElse({mssql:()=>e`
            IF NOT EXISTS (SELECT * FROM sys.indexes WHERE name = ${E} AND object_id = OBJECT_ID(${s}))
            CREATE INDEX ${e(E)}
            ON ${i} (request_id, kind, acked);
          `,mysql:()=>e`
            CREATE INDEX ${e(E)}
            ON ${i} (request_id, kind, acked);
          `.unprepared.pipe(d.ignore),pg:()=>e`
            CREATE INDEX IF NOT EXISTS ${e(E)}
            ON ${i} (request_id, kind, acked);
          `,orElse:()=>e`
            CREATE INDEX IF NOT EXISTS ${e(E)}
            ON ${i} (request_id, kind, acked);
          `})}),"0002_entity_type_size":d.gen(function*(){let e=(yield*T.W).withoutTransforms(),r=e(t);yield*e.onDialectOrElse({mssql:()=>e`
            ALTER TABLE ${r} ALTER COLUMN entity_type VARCHAR(150) NOT NULL;
          `,mysql:()=>e`
            ALTER TABLE ${r} MODIFY entity_type VARCHAR(150) NOT NULL;
          `.unprepared.pipe(d.ignore),pg:()=>e`
            ALTER TABLE ${r} ALTER COLUMN entity_type TYPE VARCHAR(150);
          `,orElse:()=>d.void})}),"0003_pg_messages_rowid_index":d.gen(function*(){let e=(yield*T.W).withoutTransforms(),r=e(t),i=`${t}_rowid_idx`;yield*e.onDialectOrElse({pg:()=>e`
            CREATE INDEX IF NOT EXISTS ${e(i)}
            ON ${r} (rowid)
          `,orElse:()=>d.void})}),"0004_mssql_lookup_indexes":d.gen(function*(){let e=(yield*T.W).withoutTransforms(),r=(r,i,t)=>e`
          IF NOT EXISTS (SELECT * FROM sys.indexes WHERE name = ${r} AND object_id = OBJECT_ID(${i}))
          CREATE INDEX ${e(r)} ON ${e(i)} (${e.literal(t)})
        `;yield*e.onDialectOrElse({mssql:()=>d.all([r(`${t}_shard_idx`,t,"shard_id, processed, last_read, deliver_at"),r(`${t}_request_id_idx`,t,"request_id"),r(`${s}_request_lookup_idx`,s,"request_id, kind, acked")],{discard:!0}),orElse:()=>d.void})}),"0005_retention_index":a("retention_idx","entity_type, processed, last_reply_id"),"0006_address_index":a("address_idx","entity_type, entity_id, tag","entity_type, entity_id(128), tag")})},x=e=>n.L({})({loader:B(e),table:`${e?.prefix??"cluster"}_migrations`}).pipe(d.asVoid,d.orDie),P=e=>l.effectDiscard(x(e)),w=e=>l.effect(F.MessageStorage,d.flatMap(X(e),F.makeEncoded)).pipe(l.provide(M.layerGenerator)),G=e=>w(e).pipe(l.provide(P(e))),V=G({}),b={Request:0,AckChunk:1,Interrupt:2},Y={WithExit:0,Chunk:null},J=e=>null!==e.kind&&Number(e.kind)===Y.WithExit?{_tag:"WithExit",id:String(e.id),requestId:String(e.request_id),exit:JSON.parse(e.payload)}:{_tag:"Chunk",id:String(e.id),requestId:String(e.request_id),values:JSON.parse(e.payload),sequence:Number(e.sequence)}}};