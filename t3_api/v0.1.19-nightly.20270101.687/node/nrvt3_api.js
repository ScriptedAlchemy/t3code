"use strict";exports.ids=["nrv"],exports.modules={tOe(e,r,a){a.N(r);var s=a.r("Co"),t=a.r("Xm"),d=a.r("P8"),E=a.r("oF3"),i=a.r("Jn"),l=a.r("Mh"),n=a.r("HI"),T=a.r("Qxq"),o=a.r("dM1"),u=a.r("aL"),c=a.r("yW"),p=a.r("Ew"),N=a.r("fiq"),$=a.r("Uj"),L=a.r("s5");let A=E.withTracerEnabled(!1),_=E.fnUntraced(function*(e){let r=yield*L.ShardingConfig,a=Array.from(L.shardGroupConfig(r).available),l=p.L(r),T=(yield*o.W).withoutTransforms(),_="pglite"===T.driver,h=r.shardLockDisableAdvisory||_,R=yield*E.scope,S=e?.prefix??"cluster",O=e=>`${S}_${e}`,U=(e=>{let r=new TextEncoder().encode(`effect-cluster:${e}`),a=0x811c9dc5;for(let e=0;e<r.length;e++)a=Math.imul(a^r[e],0x1000193);return 0|a})(S),D=U>>>0,I=E.fnUntraced(function*(e,r){for(;;){let a=r??`cluster:pid:${Math.random()*Number.MAX_SAFE_INTEGER|0}`,s=(yield*e.executeValuesUnprepared(`SELECT GET_LOCK('${a}', 10), IS_USED_LOCK('${a}')`,[]))[0];if(null!==s[0])return{pid:Number(s[1]),pinLock:a}}}),m=Math.min(Math.ceil(d.toMillis(d.fromInputUnsafe(r.shardLockExpiration))),0x7fffffff),f=Math.ceil(d.toSeconds(r.shardLockExpiration)),C=Math.min(Math.max(1,f),31536e3),y=_?void 0:T.onDialectOrElse({pg:()=>E.fnUntraced(function*(e){let r=yield*E.orDie(T.reserve).pipe(n.provide(e));if(h)return[r,{pid:0,pinLock:void 0}];yield*n.addFinalizerExit(e,()=>r.executeRaw("SELECT pg_advisory_unlock_all(), (SELECT set_config(name, reset_val, false) FROM pg_settings WHERE name = 'idle_session_timeout')",[]).pipe(E.timeout(l),E.interruptible,E.ignoreCause));let a=(yield*r.executeValues(`SELECT pg_backend_pid(), (SELECT set_config(name, '${m}', false) FROM pg_settings WHERE name = 'idle_session_timeout')`,[]))[0][0];return[r,{pid:a,pinLock:void 0}]},E.orDie),mysql:()=>E.fnUntraced(function*(e){let r=yield*E.orDie(T.reserve).pipe(n.provide(e));if(h)return[r,{pid:0,pinLock:void 0}];let a=Number((yield*r.executeValues("SELECT @@SESSION.wait_timeout",[]))[0][0]);yield*n.addFinalizerExit(e,()=>r.executeValuesUnprepared("SELECT RELEASE_ALL_LOCKS()",[]).pipe(E.andThen(r.executeRaw(`SET SESSION wait_timeout = ${a}`,[])),E.timeout(l),E.interruptible,E.ignoreCause)),yield*r.executeRaw(`SET SESSION wait_timeout = ${C}`,[]);let s=yield*I(r);return[r,s]},E.orDie),orElse:()=>void 0}),M=y&&(yield*c.u.from(R,y)),g=E.fnUntraced(function*(e){let r=yield*E.forkIn(e,R,{startImmediately:!0});return yield*i.join(r).pipe(E.timeout(l),E.ensuring(E.suspend(()=>void 0!==r.pollUnsafe()?E.void:i.interrupt(r).pipe(E.forkIn(R,{startImmediately:!0}),E.asVoid))))}),q=e=>{let r=M?.rebuildUnsafe({from:e});return r?g(r).pipe(E.exit,E.forkIn(R,{startImmediately:!0}),E.asVoid):E.void},H=e=>E.flatMap(M.await,r=>E.onError(e(r[0],r[1].pid,r[1]),e=>t.hasInterruptsOnly(e)?E.void:q(r))),F=T(O("runners")),V=O("locks"),P=T(V),b=T.onDialectOrElse({pg:()=>"NOW()",mysql:()=>"NOW()",mssql:()=>"GETDATE()",orElse:()=>"CURRENT_TIMESTAMP"}),v=T.literal(b),W=T.literal('ORDER BY shard_id COLLATE "C"'),x=T.literal(f.toString()),k=T.onDialectOrElse({pg:()=>T`${v} - INTERVAL '${x} seconds'`,mysql:()=>T`DATE_SUB(${v}, INTERVAL ${x} SECOND)`,mssql:()=>T`DATEADD(SECOND, -${x}, ${v})`,orElse:()=>T`datetime(${v}, '-${x} seconds')`}),w=T.onDialectOrElse({mssql:()=>e=>+!!e,sqlite:()=>e=>+!!e,orElse:()=>e=>e}),Y=T.onDialectOrElse({mssql:()=>(e,r,a)=>T`
        MERGE ${F} AS target
        USING (SELECT ${e} AS address, ${r} AS runner, ${v} AS last_heartbeat, ${w(a)} AS healthy) AS source
        ON target.address = source.address
        WHEN MATCHED THEN
          UPDATE SET runner = source.runner, last_heartbeat = source.last_heartbeat, healthy = source.healthy
        WHEN NOT MATCHED THEN
          INSERT (address, runner, last_heartbeat, healthy)
          VALUES (source.address, source.runner, source.last_heartbeat, source.healthy)
        OUTPUT INSERTED.machine_id;
      `.values,mysql:()=>(e,r,a)=>T`
        INSERT INTO ${F} (address, runner, last_heartbeat, healthy)
        VALUES (${e}, ${r}, ${v}, ${a})
        ON DUPLICATE KEY UPDATE
          runner = VALUES(runner),
          last_heartbeat = VALUES(last_heartbeat),
          healthy = VALUES(healthy);
        SELECT machine_id FROM ${F} WHERE address = ${e};
      `.unprepared.pipe(E.map(e=>[[e[1][0].machine_id]])),pg:()=>(e,r,a)=>T`
        INSERT INTO ${F} (address, runner, last_heartbeat, healthy)
        VALUES (${e}, ${r}, ${v}, ${a})
        ON CONFLICT (address) DO UPDATE
        SET runner = EXCLUDED.runner,
            last_heartbeat = EXCLUDED.last_heartbeat,
            healthy = EXCLUDED.healthy
        RETURNING machine_id
      `.values,orElse:()=>(e,r,a)=>T`
        INSERT INTO ${F} (address, runner, last_heartbeat, healthy)
        VALUES (${e}, ${r}, ${v}, ${w(a)})
        ON CONFLICT(address) DO UPDATE SET
          runner = excluded.runner,
          last_heartbeat = excluded.last_heartbeat,
          healthy = excluded.healthy
        RETURNING machine_id;
      `.values}),K=e=>{if(!M)return e;let[r,a]=e.compile();return H(e=>e.executeRaw(r,a))},X=e=>{if(!M)return e.values;let[r,a]=e.compile();return H(e=>e.executeUnprepared(r,a,void 0))},G=e=>{if(!M)return e.values;let[r,a]=e.compile();return H(e=>e.executeValues(r,a))},B=E.fnUntraced(function*(e,r,a){let s=[],t=new Map(a.map(e=>[z.get(e),e])),d=yield*e.executeValues(`SELECT objid FROM pg_locks WHERE locktype = 'advisory' AND granted = true AND classid = ${D} AND objsubid = 2 AND pid = ${r} ORDER BY objid`,[]);for(let e=0;e<d.length;e++){let r=d[e][0],a=t.get(r);void 0!==a&&(s.push(a),t.delete(r))}return[s,t]}),j=E.fnUntraced(function*(e,r,a){let s=(yield*e.executeValuesUnprepared(`SELECT ${es}`,[]))[0],t=[],d=[];for(let e=0;e<a.length;e++){let E=a[e],i=s[J.get(E)];null!==i&&Number(i)===r?t.push(E):d.push(E)}return[t,d]}),Q=T.onDialectOrElse({pg:()=>h?(e,r)=>{let a=r.map(r=>T`(${eE(r)}, ${eE(e)}, ${v})`);return T`
            INSERT INTO ${P} (shard_id, address, acquired_at)
            SELECT * FROM (VALUES ${T.csv(a)}) AS requested (shard_id, address, acquired_at)
            ${W}
            ON CONFLICT (shard_id) DO UPDATE
            SET address = ${e}, acquired_at = ${v}
            WHERE ${P}.address = ${e}
              OR ${P}.acquired_at < ${k}
`.pipe(K,E.andThen(et(e,r)))}:(e,r)=>H(E.fnUntraced(function*(e,a){let[s,t]=yield*B(e,a,r);if(0===t.size)return s;let d=(yield*e.executeUnprepared(`SELECT ${er(t)}`,[],void 0))[0];for(let e in d)d[e]&&s.push(e);return s})),mysql:()=>h?(e,r)=>{let a=r.map(r=>T`(${eE(r)}, ${eE(e)}, ${v})`);return T`
            INSERT INTO ${P} (shard_id, address, acquired_at) VALUES ${T.csv(a)}
            ON DUPLICATE KEY UPDATE
            address = IF(address = VALUES(address) OR acquired_at < ${k}, VALUES(address), address),
            acquired_at = IF(address = VALUES(address) OR acquired_at < ${k}, VALUES(acquired_at), acquired_at)
`.pipe(X,E.andThen(et(e,r)))}:(e,r)=>H(E.fnUntraced(function*(e,a){let[s,t]=yield*j(e,a,r);if(0===t.length)return s;let d=(yield*e.executeValuesUnprepared(`SELECT ${ea(t)}`,[]))[0];for(let e=0;e<d.length;e++)1===d[e]&&s.push(t[e]);return s})),mssql:()=>(e,r)=>{let a=r.map(r=>T`(${eE(r)}, ${eE(e)}, ${v})`);return T`
        MERGE ${P} WITH (HOLDLOCK) AS target
        USING (SELECT * FROM (VALUES ${T.csv(a)})) AS source (shard_id, address, acquired_at)
        ON target.shard_id = source.shard_id
        WHEN MATCHED AND (target.address = source.address OR DATEDIFF(SECOND, target.acquired_at, ${v}) > ${x}) THEN
          UPDATE SET address = source.address, acquired_at = source.acquired_at
        WHEN NOT MATCHED THEN
          INSERT (shard_id, address, acquired_at)
          VALUES (source.shard_id, source.address, source.acquired_at);
      `.pipe(E.andThen(et(e,r)),T.withTransaction)},orElse:()=>(e,r)=>{let a=r.map(r=>T`(${eE(r)}, ${eE(e)}, ${v})`);return T`
        WITH source(shard_id, address, acquired_at) AS (VALUES ${T.csv(a)})
        INSERT INTO ${P} (shard_id, address, acquired_at)
        SELECT source.shard_id, source.address, source.acquired_at
        FROM source
        WHERE NOT EXISTS (
          SELECT 1 FROM ${P}
          WHERE shard_id = source.shard_id
          AND address != ${e}
          AND (strftime('%s', ${v}) - strftime('%s', acquired_at)) <= ${x}
        )
        ON CONFLICT(shard_id) DO UPDATE
        SET address = ${e}, acquired_at = ${v}
      `.pipe(E.andThen(et(e,r)),T.withTransaction)}}),z=new Map;for(let e=0;e<a.length;e++){let s=a[e],t=(e+1)*1e6;for(let e=1;e<=r.shardsPerGroup;e++){let r=$.make(s,e).toString(),a=t+e;z.set(r,a)}}let J=new Map,Z=new Map,ee=new Map;{let e=0;for(let s=0;s<a.length;s++){let t=a[s];for(let a=1;a<=r.shardsPerGroup;a++){let r=$.make(t,a).toString(),s=`${S}.${r}`;J.set(r,e++),Z.set(r,s),ee.set(s,r)}}}let er=e=>Array.from(e.entries(),([e,r])=>`pg_try_advisory_lock(${U}, ${e}) AS "${r}"`).join(", "),ea=e=>e.map(e=>`GET_LOCK('${Z.get(e)}', 0) AS "${e}"`).join(", "),es=Array.from(Z.entries(),([e,r])=>`IS_USED_LOCK('${r}') AS "${e}"`).join(", "),et=(e,r)=>T`
      SELECT shard_id FROM ${T(V)}
      WHERE address = ${e}
      AND acquired_at >= ${k}
      AND shard_id IN ${ei(r)}
    `.pipe(G,E.map(e=>e.map(e=>e[0]))),ed=T.onDialectOrElse({mssql:()=>e=>`N'${e}'`,orElse:()=>e=>`'${e}'`}),eE=e=>T.literal(ed(e)),ei=e=>T.literal(`(${e.map(ed).join(",")})`),el=T.onDialectOrElse({pg:()=>h?(e,r)=>T`
          WITH locked AS (
            SELECT shard_id FROM ${P}
            WHERE address = ${e} AND shard_id IN ${ei(r)}
            ${W} FOR UPDATE
          )
          UPDATE ${P}
          SET acquired_at = ${v}
          WHERE address = ${e} AND shard_id IN (SELECT shard_id FROM locked)
          RETURNING shard_id
        `.pipe(G,E.map(e=>e.map(e=>e[0]))):(e,r)=>H((e,a)=>E.map(B(e,a,r),([e])=>e)),mysql:()=>h?(e,r)=>{let a=ei(r);return T`
          UPDATE ${P}
          SET acquired_at = ${v}
          WHERE address = ${e} AND shard_id IN ${a};
          SELECT shard_id FROM ${P} WHERE address = ${e} AND shard_id IN ${a}
        `.pipe(X,E.map(e=>e[1].map(e=>e.shard_id)))}:(e,r)=>H((e,a)=>E.map(j(e,a,r),([e])=>e)),mssql:()=>(e,r)=>T`
        UPDATE ${P}
        SET acquired_at = ${v}
        OUTPUT inserted.shard_id
        WHERE address = ${e} AND shard_id IN ${ei(r)}
      `.pipe(G,E.map(e=>e.map(e=>e[0]))),orElse:()=>(e,r)=>T`
        UPDATE ${P}
        SET acquired_at = ${v}
        WHERE address = ${e} AND shard_id IN ${ei(r)}
        RETURNING shard_id
      `.pipe(G,E.map(e=>e.map(e=>e[0])))}),en=e=>E.suspend(()=>{let r=M?.getUnsafe();return E.onError(g(e),()=>void 0!==r?q(r):M?.getUnsafe()===void 0?q():E.void)}),eT=T.onDialectOrElse({pg:()=>h?(e,r)=>T`DELETE FROM ${P} WHERE address = ${e} AND shard_id = ${r}`.pipe(K):(e,r)=>H(E.fnUntraced(function*(e){let a=z.get(r);for(let r=0;r<5;r++)if(yield*e.executeRaw(`SELECT pg_advisory_unlock(${U}, ${a})`,[]),0===(yield*e.executeValues(`SELECT 1 FROM pg_locks WHERE locktype = 'advisory' AND granted = true AND classid = ${D} AND objid = ${a} AND objsubid = 2 AND pid = pg_backend_pid()`,[])).length)return;yield*e.executeRaw("SELECT pg_advisory_unlock_all()",[])})),mysql:()=>h?(e,r)=>T`DELETE FROM ${P} WHERE address = ${e} AND shard_id = ${r}`.pipe(K):(e,r)=>H(E.fnUntraced(function*(e,a){let s=Z.get(r);for(;;){yield*e.executeValuesUnprepared(`SELECT RELEASE_LOCK('${s}')`,[]);let r=yield*e.executeValuesUnprepared(`SELECT IS_USED_LOCK('${s}')`,[]);if(0===r.length||Number(r[0][0])!==a)return}})),orElse:()=>(e,r)=>T`DELETE FROM ${P} WHERE address = ${e} AND shard_id = ${r}`}),eo=T.onDialectOrElse({pg:()=>e=>h?T`
          WITH locked AS (
            SELECT shard_id FROM ${P} WHERE address = ${e} ${W} FOR UPDATE
          )
          DELETE FROM ${P} WHERE address = ${e} AND shard_id IN (SELECT shard_id FROM locked)
        `.pipe(K):T`SELECT pg_advisory_unlock_all()`.pipe(K,E.asVoid),mysql:()=>e=>h?T`DELETE FROM ${P} WHERE address = ${e}`.pipe(K):H(E.fnUntraced(function*(e,r,a){yield*e.executeValuesUnprepared("SELECT RELEASE_ALL_LOCKS()",[]);let s=yield*I(e,a.pinLock);a.pid=s.pid})),orElse:()=>e=>T`DELETE FROM ${P} WHERE address = ${e}`});return N.makeEncoded({getRunners:T`SELECT runner, healthy FROM ${F} WHERE last_heartbeat > ${k}`.values.pipe(u.PersistenceError.refail,E.map(s.map(([e,r])=>[String(e),!!r])),A),register:(e,r,a)=>Y(e,r,a).pipe(E.map(e=>Number(e[0][0])),u.PersistenceError.refail,A),unregister:e=>T`DELETE FROM ${F} WHERE address = ${e} OR last_heartbeat < ${k}`.pipe(E.asVoid,u.PersistenceError.refail,A),setRunnerHealth:(e,r)=>T`UPDATE ${F} SET healthy = ${w(r)} WHERE address = ${e}`.pipe(E.asVoid,u.PersistenceError.refail,A),acquire:(e,r)=>en(M?E.catch(Q(e,r),()=>Q(e,r)):Q(e,r)).pipe(u.PersistenceError.refail,A),refresh:(e,r)=>{let a=T`UPDATE ${F} SET last_heartbeat = ${v} WHERE address = ${e}`;return 0===r.length?g(a).pipe(E.as([]),u.PersistenceError.refail,A):en(a.pipe(T.onDialectOrElse({mysql:()=>h?K:e=>e,orElse:()=>K}),E.andThen(el(e,r)))).pipe(u.PersistenceError.refail,A)},release:(e,r)=>en(eT(e,r)).pipe(E.asVoid,u.PersistenceError.refail,A),releaseAll:e=>en(eo(e)).pipe(E.asVoid,u.PersistenceError.refail,A)})},A),h=e=>E.andThen(S(e),_(e)),R=e=>{let r=e.prefix??"cluster",a=e=>`${r}_${e}`,s=a("runners"),t=a("locks");return T.i({"0001_create_tables":E.gen(function*(){let e=(yield*o.W).withoutTransforms(),r=e(s),a=e(t);yield*e.onDialectOrElse({mssql:()=>e`
            IF OBJECT_ID(N'${r}', N'U') IS NULL
            CREATE TABLE ${r} (
              machine_id INT IDENTITY PRIMARY KEY,
              address VARCHAR(255) NOT NULL,
              runner TEXT NOT NULL,
              healthy BIT NOT NULL DEFAULT 1,
              last_heartbeat DATETIME NOT NULL DEFAULT GETDATE(),
              UNIQUE(address)
            )
          `,mysql:()=>e`
            CREATE TABLE IF NOT EXISTS ${r} (
              machine_id INT AUTO_INCREMENT PRIMARY KEY,
              address VARCHAR(255) NOT NULL,
              runner TEXT NOT NULL,
              healthy BOOLEAN NOT NULL DEFAULT TRUE,
              last_heartbeat DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
              UNIQUE(address)
            )
          `,pg:()=>e`
            CREATE TABLE IF NOT EXISTS ${r} (
              machine_id SERIAL PRIMARY KEY,
              address VARCHAR(255) NOT NULL,
              runner TEXT NOT NULL,
              healthy BOOLEAN NOT NULL DEFAULT TRUE,
              last_heartbeat TIMESTAMP NOT NULL DEFAULT NOW(),
              UNIQUE(address)
            )
          `,orElse:()=>e`
            CREATE TABLE IF NOT EXISTS ${r} (
              machine_id INTEGER PRIMARY KEY AUTOINCREMENT,
              address TEXT NOT NULL,
              runner TEXT NOT NULL,
              healthy INTEGER NOT NULL DEFAULT 1,
              last_heartbeat DATETIME NOT NULL DEFAULT (CURRENT_TIMESTAMP),
              UNIQUE(address)
            )
          `}),yield*e.onDialectOrElse({mssql:()=>e`
            IF OBJECT_ID(N'${a}', N'U') IS NULL
            CREATE TABLE ${a} (
              shard_id VARCHAR(50) PRIMARY KEY,
              address VARCHAR(255) NOT NULL,
              acquired_at DATETIME NOT NULL
            )
          `,mysql:()=>e`
            CREATE TABLE IF NOT EXISTS ${a} (
              shard_id VARCHAR(50) PRIMARY KEY,
              address VARCHAR(255) NOT NULL,
              acquired_at DATETIME NOT NULL
            )
          `,pg:()=>e`
            CREATE TABLE IF NOT EXISTS ${a} (
              shard_id VARCHAR(50) PRIMARY KEY,
              address VARCHAR(255) NOT NULL,
              acquired_at TIMESTAMP NOT NULL
            )
          `,orElse:()=>e`
            CREATE TABLE IF NOT EXISTS ${a} (
              shard_id TEXT PRIMARY KEY,
              address TEXT NOT NULL,
              acquired_at DATETIME NOT NULL
            )
          `})})})},S=e=>T.L({})({loader:R(e),table:`${e.prefix??"cluster"}_runner_migrations`}).pipe(E.asVoid,E.orDie),O=e=>l.effect(N.RunnerStorage)(h(e)),U=O({});a.d(r,{},{layer:U,layerMigrations:e=>l.effectDiscard(S(e)),layerStorage:e=>l.effect(N.RunnerStorage)(_(e)),layerWith:O,make:h,migrations:R})}};