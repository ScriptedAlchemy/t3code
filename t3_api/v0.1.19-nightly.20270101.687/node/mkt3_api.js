"use strict";exports.ids=["mk"],exports.modules={Qxq(e,t,i){var a=i.r("Co"),r=i.r("zZR"),n=i.r("oF3"),o=i.r("F0"),l=i.r("Up"),s=i.r("AG"),d=i.r("dM1");class m extends r.TaggedError("MigrationError"){}let E=(e,t)=>{let i=e`${e(t)}`.compile(!0)[0];return n.map(e`SELECT 1 AS found WHERE to_regclass(${i}) IS NOT NULL`.withoutTransform,e=>e.length>0)},g=s.make(([e],[t])=>s.Number(e,t));i.d(t,{},{L:({transformWrites:e=o.identity,dumpSchema:t=()=>n.void})=>({loader:i,schemaDirectory:r,table:s="effect_sql_migrations"})=>n.gen(function*(){let g=yield*d.W,c=e(g.onDialectOrElse({mssql:()=>g`IF OBJECT_ID(N'${g.literal(s)}', N'U') IS NULL
  CREATE TABLE ${g(s)} (
    migration_id INT NOT NULL PRIMARY KEY,
    name VARCHAR(255) NOT NULL,
    created_at DATETIME NOT NULL DEFAULT GETDATE()
  )`,mysql:()=>g`CREATE TABLE IF NOT EXISTS ${g(s)} (
  migration_id INTEGER UNSIGNED NOT NULL,
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  name VARCHAR(255) NOT NULL,
  PRIMARY KEY (migration_id)
)`,clickhouse:()=>g`CREATE TABLE IF NOT EXISTS ${g(s)} (
  migration_id Int32,
  created_at DateTime DEFAULT now(),
  name String
) ENGINE = MergeTree
ORDER BY migration_id`,pg:()=>g`CREATE TABLE ${g(s)} (
  migration_id integer primary key,
  created_at timestamp with time zone not null default now(),
  name text not null
)`,orElse:()=>g`CREATE TABLE IF NOT EXISTS ${g(s)} (
  migration_id integer PRIMARY KEY NOT NULL,
  created_at datetime NOT NULL DEFAULT current_timestamp,
  name VARCHAR(255) NOT NULL
)`})),p=g.onDialectOrElse({pg:()=>n.flatMap(E(g,s),e=>e?n.void:n.asVoid(c).pipe(n.catch(e=>n.flatMap(E(g,s),t=>t?n.void:n.fail(e))))),orElse:()=>c}),u=t=>e(g`INSERT INTO ${g(s)} ${g.insert(a.map(t,([e,t])=>({migration_id:e,name:t})))}`.withoutTransform),T=n.map(g`SELECT migration_id, name, created_at FROM ${g(s)} ORDER BY migration_id DESC`.withoutTransform,e=>l.map(l.fromNullishOr(e[0]),({created_at:e,migration_id:t,name:i})=>({id:t,name:i,createdAt:e}))),f=([e,t,i])=>n.catchDefect(i,i=>n.fail(new m({kind:"ImportError",message:`Could not import migration "${e}_${t}"

${i}`}))).pipe(n.flatMap(i=>n.isEffect(i)?n.succeed(i):i.default?n.succeed(i.default?.default??i.default):n.fail(new m({kind:"ImportError",message:`Default export not found for migration "${e}_${t}"`}))),n.filterOrFail(e=>n.isEffect(e),()=>new m({kind:"ImportError",message:`Default export was not an Effect for migration "${e}_${t}"`}))),L=g.onDialectOrElse({clickhouse:()=>!1,orElse:()=>!0}),N=n.gen(function*(){yield*g.onDialectOrElse({pg:()=>g`LOCK TABLE ${g(s)} IN ACCESS EXCLUSIVE MODE`,orElse:()=>n.void});let[e,t]=yield*n.all([T,i]);if(new Set(t.map(([e])=>e)).size!==t.length)return yield*new m({kind:"Duplicates",message:"Found duplicate migration id's"});let r=[];for(let i of t){let[t,a]=i;l.isSome(e)&&t<=e.value.id||r.push([t,a,(yield*f(i))])}return L&&a.isArrayNonEmpty(r)&&(yield*o.pipe(u(a.map(r,([e,t])=>[e,t])),n.mapError(e=>{let t;return"ConstraintError"===(t=e).reason._tag||"UniqueViolation"===t.reason._tag?new m({kind:"Locked",message:"Migrations already running"}):e}))),yield*n.forEach(r,([e,t,i])=>n.logDebug("Running migration").pipe(n.flatMap(()=>n.mapError(i,i=>new m({cause:i,kind:"Failed",message:`Migration "${e}_${t}" failed`}))),n.andThen(L?n.void:u([[e,t]])),n.annotateLogs("migration_id",String(e)),n.annotateLogs("migration_name",t),n.withSpan(`Migrator ${e}_${t}`)),{discard:!0}),yield*o.pipe(T,n.flatMap(l.match({onNone:()=>n.logDebug("Migrations complete"),onSome:e=>n.logDebug("Migrations complete").pipe(n.annotateLogs("latest_migration_id",e.id.toString()),n.annotateLogs("latest_migration_name",e.name))}))),r.map(([e,t])=>[e,t])});yield*p;let _=yield*o.pipe(L?g.withTransaction(N):N,n.catchTag("MigrationError",e=>"Locked"===e.kind?n.as(n.logDebug(e.message),[]):n.fail(e)));return r&&_.length>0&&(yield*t(`${r}/_schema.sql`,s).pipe(n.catchCause(e=>n.logInfo("Could not dump schema",e)))),_}).pipe(n.withSpan("Migrator.run",{attributes:{"effect.sql.migrator.table":s}},{captureStackTrace:!1})),i:e=>o.pipe(Object.keys(e),a.flatMapNullishOr(e=>e.match(/^(\d+)_(.+)$/)),a.map(([t,i,a])=>[Number(i),a,n.succeed(e[t])]),a.sort(g),n.succeed)})},dM1(e,t,i){var a=i.r("Ld");let r=a.Service("effect/sql/SqlClient"),n=a.Reference("effect/sql/SqlClient/SafeIntegers",{defaultValue:()=>!1}),o=a.Reference("effect/sql/SqlClient/BeginTransaction",{defaultValue:()=>void 0});i.d(t,{},{U:o,W:r,X:n})}};