// Painel Pague Menos + Extrafarma: leitura contínua da API da Bee (somente GET), histórico em cache/dias
// e a página que atualiza sozinha via SSE. Sem dependências (Node 20+).
//
// Buscando das lojas prioritárias: a cada minuto. Indicadores do grupo: a cada KPI_MINUTOS, só das lojas
// do grupo. Conferência às 04:00: relê ontem na franquia inteira, e é assim que uma loja nova aparece.
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { configurar, coletar, entregadoresProximos, IDS_PRIORITARIAS, lerBuscando, lerEntregadores, ORDEM_MOD, P, pedidoBuscando, PGM_PONTA, PRAZO_MOD, temAcesso, tempoOtd, VERSAO_DIA } from './coletor.mjs';
import { analisarCancelamentos, analisarDia, analisarLojas, evolucao, filtrarModalidade, PRAZO_CLIENTE, PRIORITARIAS, rankingEntregadores, somarDias } from './analise.mjs';

const DIR = path.dirname(fileURLToPath(import.meta.url));
let arqEnv = '';
try { arqEnv = fs.readFileSync(path.join(DIR, '.env'), 'utf8'); } catch {}
const env = Object.fromEntries(arqEnv.split(/\r?\n/).map((l) => l.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)$/)).filter(Boolean).map((m) => [m[1], m[2].trim()]));
const cfg = (k, padrao) => process.env[k] || env[k] || padrao;
const PORT = Number(cfg('PORT', 3070));
const KPI_MS = Number(cfg('KPI_MINUTOS', 5)) * 60e3;
const BUSCA_MS = Number(cfg('BUSCA_SEGUNDOS', 60)) * 1000;
const DIAS_ENTREGADORES = 30;
const CACHE = path.join(DIR, 'cache');
const DIAS = path.join(CACHE, 'dias');
const ARQ_COLETAS = path.join(CACHE, 'coletas.json');
const ARQ_USO = path.join(CACHE, 'uso.json');
const ARQ_ENTREGADORES = path.join(CACHE, 'entregadores.json');
fs.mkdirSync(DIAS, { recursive: true });
const log = (...a) => console.log(new Date().toLocaleString('pt-BR', { timeZone: 'America/Fortaleza' }), ...a);
const lerJson = (arq, padrao) => { try { return JSON.parse(fs.readFileSync(arq, 'utf8')); } catch { return padrao; } };

// Login de quem abre o painel: no .env ficam só os hashes (configurar-senha-painel.ps1). Sem eles o painel
// fica aberto e o destino do cliente só com bairro; o endereço completo só existe com o login ativo.
const LOGIN = { usuario: cfg('PAINEL_USUARIO'), sal: cfg('PAINEL_SENHA_SAL'), hash: cfg('PAINEL_SENHA_HASH'), token: cfg('PAINEL_TOKEN_HASH') };
const TEM_LOGIN = !!(LOGIN.usuario && LOGIN.sal && LOGIN.hash && LOGIN.token);

configurar({ base: cfg('BEE_API_BASE_URL'), usuario: cfg('BEE_API_USERNAME'), senha: cfg('BEE_API_PASSWORD'), cache: CACHE, destinoCompleto: TEM_LOGIN });

const sha256 = (s) => crypto.createHash('sha256').update(s).digest('hex');
const iguais = (a, b) => a.length === b.length && crypto.timingSafeEqual(Buffer.from(a), Buffer.from(b));
const aceitos = new Set();   // hash do cabeçalho já conferido: evita refazer o PBKDF2 a cada requisição
const falhas = new Map();    // ip -> { n, ate }: limita tentativas de senha
const MAX_FALHAS = 10, JANELA_FALHAS = 15 * 60e3;

function conferirCabecalho(h) {
  if (h.startsWith('Bearer ')) return iguais(sha256(h.slice(7).trim()), LOGIN.token);
  if (!h.startsWith('Basic ')) return false;
  const texto = Buffer.from(h.slice(6), 'base64').toString('utf8');
  const i = texto.indexOf(':');
  if (i < 0) return false;
  const hash = crypto.pbkdf2Sync(texto.slice(i + 1), Buffer.from(LOGIN.sal, 'hex'), 200000, 32, 'sha256').toString('hex');
  return iguais(texto.slice(0, i), LOGIN.usuario) && iguais(hash, LOGIN.hash);
}
// Devolve true quando a requisição pode seguir; senão já respondeu 401 ou 429.
function autorizar(req, res) {
  if (!TEM_LOGIN) return true;
  const h = req.headers.authorization || '';
  if (h && aceitos.has(sha256(h))) return true;
  // o Caddy acrescenta o ip real no fim da lista
  const ip = String(req.headers['x-forwarded-for'] || req.socket.remoteAddress || '').split(',').pop().trim();
  const f = falhas.get(ip);
  if (f && f.ate < Date.now()) falhas.delete(ip);
  if (falhas.get(ip)?.n >= MAX_FALHAS) {
    res.writeHead(429, { 'Retry-After': '900', 'Content-Type': 'text/plain; charset=utf-8' }).end('Muitas tentativas. Tente de novo em 15 minutos.');
    return false;
  }
  if (h && conferirCabecalho(h)) { aceitos.add(sha256(h)); falhas.delete(ip); return true; }
  if (h) falhas.set(ip, { n: (falhas.get(ip)?.n || 0) + 1, ate: falhas.get(ip)?.ate || Date.now() + JANELA_FALHAS });
  res.writeHead(401, { 'WWW-Authenticate': 'Basic realm="Painel Pague Menos", charset="UTF-8"', 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' }).end('Informe usuário e senha.');
  return false;
}

// O WhatsApp é todo do Radar: ofertas, limites e a resposta "Sim" ficam lá, e um envio paralelo daqui
// repetiria ofertas e perderia o "Sim". Este painel só repassa, pela rede interna da VPS.
const RADAR = String(cfg('RADAR_URL', 'http://painel-tempo-real:3040')).replace(/\/+$/, '');
const ESPERA_RADAR_MS = 80e3; // um ciclo do alerta do Radar, com folga
const noRadar = (caminho, opcoes = {}, ms = 5000) => fetch(RADAR + caminho, { ...opcoes, signal: AbortSignal.timeout(ms) });

// Lojas do grupo, do cadastro; loja nova entra quando aparece na conferência das 04:00.
const LOJAS_CADASTRO = lerJson(path.join(DIR, 'lojas-pmef.json'), []);

// ---------------------------------------------------------------------- tempo
const OFFSET = '-03:00'; // Fortaleza não tem horário de verão
const hoje = () => new Date().toLocaleDateString('sv-SE', { timeZone: 'America/Fortaleza' });
const somaDias = (d, n) => new Date(Date.parse(d + 'T12:00:00Z') + n * 86400e3).toISOString().slice(0, 10);
const momentoConferencia = (d) => Date.parse(`${d}T04:00:00${OFFSET}`);
function proximaConferencia() {
  const d = hoje();
  return Date.now() < momentoConferencia(d) ? momentoConferencia(d) : momentoConferencia(somaDias(d, 1));
}

// -------------------------------------------------------------------- histórico
// O OTD não conta a espera na loja (tempoOtd). Os contadores gravados de cada loja são refeitos a partir dos
// pedidos do dia, que guardam cada tempo separado; a espera vira uma média à parte (espSoma / espN).
function semEspera(d) {
  if (!Array.isArray(d.pedidos)) return d;
  const r = filtrarModalidade(d, null);
  for (const [id, l] of Object.entries(r.lojas)) if (d.lojas[id]) l.n = d.lojas[id].n;
  return { ...d, lojas: r.lojas };
}
const historico = {};
for (const f of fs.readdirSync(DIAS)) {
  if (!f.endsWith('.json')) continue;
  try { const d = JSON.parse(fs.readFileSync(path.join(DIAS, f), 'utf8')); historico[d.dia] = semEspera(d); } catch (e) { log('dia ilegível:', f, e.message); }
}
let coletas = lerJson(ARQ_COLETAS, []);
let entregadoresHist = lerJson(ARQ_ENTREGADORES, { dias: {} });

// Histórico de evolução: base importada do Painel de Evolução (importar-evolucao.py) + dias fechados aqui.
const EVOL_BASE = lerJson(path.join(CACHE, 'evolucao-base.json'), { dias: {}, nomes: {} });
const cacheEvolucao = new Map();
function dadosEvolucao(ate) {
  const porDia = { ...EVOL_BASE.dias }, nomes = { ...EVOL_BASE.nomes };
  for (const d of Object.values(historico)) {
    for (const [id, l] of Object.entries(d.lojas)) nomes[id] = l.n;
    if (d.fechado) porDia[d.dia] = Object.fromEntries(Object.entries(d.lojas).map(([id, l]) => [id, [l.dem, l.fin, l.canc]]));
  }
  return evolucao(porDia, nomes, ate);
}
function respostaEvolucao(ate) {
  // só muda quando um dia fecha ou é relido
  const versao = Object.values(historico).filter((d) => d.fechado).map((d) => d.dia + d.lido_em).sort().join();
  const chave = versao + '|' + (ate || '');
  if (!cacheEvolucao.has(chave)) {
    if (cacheEvolucao.size >= 8) cacheEvolucao.clear();
    cacheEvolucao.set(chave, JSON.stringify(dadosEvolucao(ate)));
  }
  return cacheEvolucao.get(chave);
}

function gravarDia(d) {
  const arq = path.join(DIAS, d.dia + '.json');
  fs.writeFileSync(arq + '.tmp', JSON.stringify(d));
  fs.renameSync(arq + '.tmp', arq);
  historico[d.dia] = semEspera(d);
}

const idsDoGrupo = () => {
  const s = new Set(LOJAS_CADASTRO.map(String));
  for (const d of Object.values(historico)) for (const id of Object.keys(d.lojas)) s.add(id);
  return [...s];
};

// ------------------------------------------------------------------ requisições
// Quantas requisições cada leitura gasta e o acumulado do dia: é o que o painel mostra.
const usoVazio = (dia) => ({ dia, kpi: { leituras: 0, total: 0, login: 0, paginas: 0, motivos: 0, repeticoes: 0 }, busca: { leituras: 0, total: 0, login: 0, paginas: 0, repeticoes: 0 }, ultimaKpi: null, ultimaBusca: null, proximos: { consultas: 0, total: 0, login: 0, repeticoes: 0 } });
let uso = lerJson(ARQ_USO, usoVazio(hoje()));
function somarProximos(r) {
  if (uso.dia !== hoje()) uso = usoVazio(hoje());
  const u = (uso.proximos ||= { consultas: 0, total: 0, login: 0, repeticoes: 0 });
  u.consultas++; u.total += r.total; u.login += r.login; u.repeticoes += r.repeticoes;
  fs.writeFileSync(ARQ_USO, JSON.stringify(uso));
}
function somarUso(chave, r, extra) {
  if (uso.dia !== hoje()) uso = usoVazio(hoje());
  const u = uso[chave];
  u.leituras++;
  for (const k of Object.keys(u)) if (k !== 'leituras' && r[k]) u[k] += r[k];
  uso[chave === 'kpi' ? 'ultimaKpi' : 'ultimaBusca'] = { em: new Date().toISOString(), ...r, ...extra };
  fs.writeFileSync(ARQ_USO, JSON.stringify(uso));
}

// ---------------------------------------------------------------------- leituras
let lendo = false, ultimoErro = null;

// Se uma carga longa (histórico) estiver lendo, a leitura de 5 em 5 min fica pendente e roda entre um dia e outro.
let indicadoresPendentes = false;
async function lerIndicadores() {
  if (!temAcesso()) return;
  if (lendo) { indicadoresPendentes = true; return; }
  indicadoresPendentes = false;
  lendo = true;
  try {
    // Virou o dia: a primeira leitura também fecha ontem até 23:59.
    const d = hoje(), ontem = somaDias(d, -1);
    const dias = [...(historico[ontem]?.fechado && historico[ontem]?.versao === VERSAO_DIA ? [] : [{ dia: ontem, fechado: true }]), { dia: d, fechado: false }];
    const r = await coletar(dias, gravarDia, idsDoGrupo());
    somarUso('kpi', r.reqs, { segundos: r.segundos, pedidos: r.pedidos });
    ultimoErro = null;
    log(`indicadores ok: ${r.pedidos} pedidos em ${r.segundos} s · ${r.reqs.total} requisições (login ${r.reqs.login}, páginas ${r.reqs.paginas}, motivos ${r.reqs.motivos}; ${r.reqs.repeticoes} repetidas)`);
  } catch (e) {
    ultimoErro = { em: new Date().toISOString(), erro: String(e?.message || e).slice(0, 160) };
    log('indicadores falharam:', ultimoErro.erro);
  } finally {
    lendo = false;
    emitir();
  }
}

// Conferência diária: relê ontem na franquia inteira. Se falhar, tenta de novo em 15 min, até 4 vezes.
async function conferir(tentativa = 0) {
  if (lendo) { setTimeout(() => conferir(tentativa), 60e3); return; }
  lendo = true;
  const ontem = somaDias(hoje(), -1);
  try {
    const r = await coletar([{ dia: ontem, fechado: true }], gravarDia);
    coletas = [...coletas, { em: new Date().toISOString(), tipo: 'conferência 04:00', dias: [ontem], ...r.reqs, pedidos_lidos: r.pedidos, segundos: r.segundos }].slice(-60);
    fs.writeFileSync(ARQ_COLETAS, JSON.stringify(coletas));
    log(`conferência ok: ${r.pedidos} pedidos em ${r.segundos} s · ${r.reqs.total} requisições`);
    agendarConferencia();
    setTimeout(relerAbertos, 60e3);
  } catch (e) {
    log('conferência falhou:', String(e?.message || e).slice(0, 160));
    if (tentativa < 4) setTimeout(() => conferir(tentativa + 1), 15 * 60e3);
    else agendarConferencia();
  } finally {
    lendo = false;
    emitir();
  }
}
// Dia gravado numa versão anterior (sem modalidade) é relido, um por vez, do mais recente ao mais antigo,
// só nas lojas do grupo. Roda depois da primeira leitura e não disputa com as outras.
// A API limita o login dividido com os outros painéis (429): entre um dia e outro há uma pausa, e depois de
// 2 falhas seguidas a releitura para por 15 min e recomeça pelos dias que faltam. O ao vivo tem prioridade.
const PAUSA_RELEITURA_MS = 15e3, ESPERA_FALHA_MS = 15 * 60e3;
let relendoVersao = false, semHistoricoApi = null; // semHistoricoApi: dia mais recente que a API já não devolve
async function atualizarVersao() {
  if (relendoVersao) return;
  relendoVersao = true;
  try { await relerVersao(); } finally { relendoVersao = false; }
}
async function relerVersao() {
  const velhos = Object.values(historico).filter((d) => d.fechado && d.versao !== VERSAO_DIA).map((d) => d.dia).sort().reverse();
  let falhas = 0;
  for (const dia of velhos) {
    if (falhas >= 2) {
      log(`releitura pausada por 15 min depois de 2 falhas seguidas · faltam ${velhos.length - velhos.indexOf(dia)} dia(s)`);
      setTimeout(atualizarVersao, ESPERA_FALHA_MS);
      return;
    }
    while (lendo) await new Promise((s) => setTimeout(s, 5000));
    lendo = true;
    try {
      const r = await coletar([{ dia, fechado: true }], gravarDia, idsDoGrupo());
      log(`dia ${dia} relido com modalidade: ${r.pedidos} pedidos · ${r.reqs.total} requisições`);
      falhas = 0;
    } catch (e) {
      const msg = String(e?.message || e);
      // a API só devolve pedidos dos últimos ~3 meses: dali para trás não adianta insistir
      if (/nenhum pedido de/.test(msg) && velhos.indexOf(dia) > 0 && historico[dia]?.lojas && Object.keys(historico[dia].lojas).length) {
        semHistoricoApi = dia;
        log(`a API não devolve pedidos de ${dia} para trás: ${velhos.length - velhos.indexOf(dia)} dia(s) ficam sem o início da busca (visão PGM conta a ponta 1 da criação)`);
        lendo = false; emitir();
        return;
      }
      falhas++;
      log(`releitura de ${dia} falhou:`, msg.slice(0, 160));
    } finally {
      lendo = false;
      emitir();
    }
    // o ao vivo tem prioridade: a leitura dos indicadores que ficou esperando roda antes do próximo dia
    if (indicadoresPendentes) await lerIndicadores();
    await new Promise((s) => setTimeout(s, PAUSA_RELEITURA_MS));
  }
}

// Histórico desde HISTORICO_DESDE (padrão 01/03/2026, primeiro dia com pedidos na API): dia fechado que ainda não
// existe aqui é lido, um por vez, do mais recente ao mais antigo, só nas lojas do grupo. Motivo já em cache não é
// pedido de novo. Entre um dia e outro, a leitura dos indicadores que ficou pendente roda antes.
const HISTORICO_DESDE = /^\d{4}-\d{2}-\d{2}$/.test(cfg('HISTORICO_DESDE', '')) ? cfg('HISTORICO_DESDE') : '2026-03-01';
async function completarHistorico() {
  const ontem = somaDias(hoje(), -1), faltam = [];
  for (let d = ontem; d >= HISTORICO_DESDE; d = somaDias(d, -1)) if (!historico[d]) faltam.push(d);
  if (faltam.length) log(`histórico: ${faltam.length} dia(s) para ler desde ${HISTORICO_DESDE}`);
  for (const dia of faltam) {
    while (lendo) await new Promise((s) => setTimeout(s, 5000));
    lendo = true;
    try {
      const r = await coletar([{ dia, fechado: true }], gravarDia, idsDoGrupo());
      log(`histórico: ${dia} lido · ${r.pedidos} pedidos · ${r.reqs.total} requisições (motivos ${r.reqs.motivos})`);
    } catch (e) {
      log(`histórico: ${dia} falhou:`, String(e?.message || e).slice(0, 160));
    } finally {
      lendo = false;
      emitir();
    }
    if (indicadoresPendentes) await lerIndicadores();
  }
}

// O dia é fechado às 04:00 do dia seguinte, e entrega econômica (D+1) ainda pode estar em andamento nessa hora.
// Dia com pedido em aberto é relido uma única vez, quando já passaram 2 dias, para gravar o desfecho.
async function relerAbertos() {
  const limite = somaDias(hoje(), -2);
  const dias = Object.values(historico).filter((d) => d.fechado && d.dia <= limite
    && String(d.lido_em || '') < somaDias(d.dia, 2) + 'T03:00:00Z'
    && Object.values(d.lojas).some((l) => l.dem > l.fin + l.canc)).map((d) => d.dia).sort().reverse();
  for (const dia of dias) {
    while (lendo) await new Promise((s) => setTimeout(s, 5000));
    lendo = true;
    try {
      const r = await coletar([{ dia, fechado: true }], gravarDia, idsDoGrupo());
      log(`desfecho: ${dia} relido · ${r.pedidos} pedidos · ${r.reqs.total} requisições`);
    } catch (e) {
      log(`desfecho: ${dia} falhou:`, String(e?.message || e).slice(0, 160));
    } finally {
      lendo = false;
      emitir();
    }
    if (indicadoresPendentes) await lerIndicadores();
  }
}

function agendarConferencia() {
  setTimeout(() => conferir(), Math.max(1000, proximaConferencia() - Date.now()));
}

// Entregas buscando e em andamento: ficam só em memória, porque trazem o destino da entrega.
let buscando = { em: null, lista: [], andamento: [], erro: null, destinoCompleto: TEM_LOGIN };
let buscandoEmVoo = false;
async function lerBuscandoAgora() {
  if (buscandoEmVoo || !temAcesso()) return;
  buscandoEmVoo = true;
  try {
    const r = await lerBuscando(hoje());
    // Quantas ofertas o Radar já mandou em cada entrega; sem o Radar, a lista segue sem essa contagem
    if (r.lista.length) {
      try {
        const alerta = (await (await noRadar('/api/dados')).json())['live/alerta']?.lista || [];
        for (const p of r.lista) {
          const x = alerta.find((a) => String(a.id) === String(p.id));
          if (x?.whatsapp) { p.whatsapp = x.whatsapp; p.whatsappMax = x.whatsappMax; }
        }
      } catch (e) { log('contagem de WhatsApp indisponível:', String(e?.message || e).slice(0, 100)); }
    }
    buscando = { em: r.em, lista: r.lista, andamento: r.andamento, erro: null, destinoCompleto: TEM_LOGIN };
    somarUso('busca', r.reqs, { encontradas: r.lista.length, andamento: r.andamento.length });
  } catch (e) {
    buscando = { ...buscando, erro: String(e?.message || e).slice(0, 160), erroEm: new Date().toISOString() };
    log('buscando falhou:', buscando.erro);
  } finally {
    buscandoEmVoo = false;
    emitir('buscando');
  }
}

// Histórico de entregadores: carrega os dias que faltam da janela, uma vez ao iniciar e depois a cada dia.
async function completarEntregadores() {
  if (!temAcesso()) return;
  const d = hoje(), de = somaDias(d, -DIAS_ENTREGADORES), ate = somaDias(d, -1);
  const lidoAte = entregadoresHist.ate;
  if (lidoAte === ate && entregadoresHist.de <= de) return;
  const inicio = lidoAte && lidoAte >= de && entregadoresHist.de <= de ? somaDias(lidoAte, 1) : de;
  try {
    const r = await lerEntregadores(inicio, ate);
    const dias = { ...entregadoresHist.dias, ...r.dias };
    for (const k of Object.keys(dias)) if (k < de) delete dias[k];
    entregadoresHist = { de, ate, dias };
    fs.writeFileSync(ARQ_ENTREGADORES, JSON.stringify(entregadoresHist));
    log(`entregadores ok: ${inicio} → ${ate} · ${r.reqs.total} requisições`);
    emitir();
  } catch (e) { log('entregadores falharam:', String(e?.message || e).slice(0, 160)); }
}

// --------------------------------------------------------------------- dados
// Sem filtro mostra o dia mais recente. Com `de` e `ate` soma os dias do período que existem no histórico.
const ehData = (s) => /^\d{4}-\d{2}-\d{2}$/.test(s || '');
// Prioritária sem pedido no período: o cartão mostra o nome e o bairro, não só o número.
function comNomePrioritarias(a) {
  const cat = catalogoNomes(), porNum = {};
  for (const [id, n] of Object.entries(cat)) { const m = n.match(/^\s*(\d+)\s*-\s*(PAGUE MENOS|EXTRAFARMA)\s*-\s*(.+?)\s*$/i); if (m) porNum[m[1]] = { id, nome: n, bairro: m[3], band: /EXTRAFARMA/i.test(n) ? 'EF' : 'PM' }; }
  a.prioridade = a.prioridade.map((p) => (p.semPedidos && porNum[p.num] ? { ...p, ...porNum[p.num] } : p));
  return a;
}

// Visão PGM (só quando pedida), só na Super Expressa: a ponta 1 passa a contar do início da busca por entregador (pgm1)
// e o pedido fica no prazo com cada ponta em até 20 min (regra = 1, ver noPrazo). Expressa e Econômica não mudam.
// Dia lido antes da versão 5 não tem pgm1: a ponta 1 segue da criação.
const cachePgm = new WeakMap();
function visaoPgm(d) {
  if (!d || !Array.isArray(d.pedidos)) return d;
  let x = cachePgm.get(d);
  if (x) return x;
  const pedidos = d.pedidos.map((r) => {
    if (r[P.st] !== 'F' || r[P.mod] !== 'Super Expressa') return r;
    const n = r.slice();
    if (r[P.pgm1] != null) n[P.p1] = r[P.pgm1];
    n[P.regra] = 1;
    return n;
  });
  x = semEspera({ ...d, pedidos });
  cachePgm.set(d, x);
  return x;
}
const semPgm1 = (dias) => dias.filter((d) => historico[d] && historico[d].versao !== VERSAO_DIA).length;
const foraDaApi = (dias) => (semHistoricoApi ? dias.filter((d) => d <= semHistoricoApi && historico[d]?.versao !== VERSAO_DIA).length : 0);

// Dados gerais só das lojas escolhidas: o dia fica só com os pedidos e cancelamentos delas e os contadores são refeitos
// (filtrarModalidade sem modalidade). Dia antigo, sem a lista de pedidos, fica só com as linhas das lojas.
const cacheLojas = new WeakMap();
function filtrarLojas(d, ids) {
  if (!d) return d;
  const chave = [...ids].sort().join();
  let porChave = cacheLojas.get(d);
  if (porChave?.has(chave)) return porChave.get(chave);
  const lojas = Object.fromEntries(Object.entries(d.lojas).filter(([id]) => ids.has(id)));
  const cancs = (d.cancs || []).filter((c) => ids.has(String(c.l)));
  let x;
  if (Array.isArray(d.pedidos)) {
    x = filtrarModalidade({ ...d, lojas, cancs, pedidos: d.pedidos.filter((r) => ids.has(String(r[P.loja]))) }, null);
    x.modalidade = null;
    for (const [id, l] of Object.entries(x.lojas)) if (lojas[id]) l.n = lojas[id].n;
  } else {
    const horas = Array.from({ length: 24 }, () => [0, 0, 0]);
    for (const l of Object.values(lojas)) (l.h || []).forEach((n, h) => { horas[h][0] += n; });
    x = { ...d, lojas, cancs, horas };
  }
  if (!porChave) cacheLojas.set(d, (porChave = new Map()));
  if (porChave.size > 20) porChave.clear();
  porChave.set(chave, x);
  return x;
}
// Lojas do período (sem filtro de loja nem de modalidade), para o seletor de lojas dos Dados gerais.
function lojasDoPeriodo(dias) {
  const cat = catalogoNomes(), prio = PRIO_NUMS(), dem = {};
  for (const d of dias) for (const [id, l] of Object.entries(historico[d]?.lojas || {})) dem[id] = (dem[id] || 0) + l.dem;
  for (const id of IDS_PRIORITARIAS) dem[id] ||= 0;
  return Object.entries(dem).map(([id, n]) => {
    const nome = cat[id] || 'Loja ' + id, m = nome.match(/^\s*(\d+)\s*-\s*(PAGUE MENOS|EXTRAFARMA)\s*-\s*(.+?)\s*$/i);
    return { id, num: m ? m[1] : '', bairro: m ? m[3] : nome, band: /EXTRAFARMA/i.test(nome) ? 'EF' : 'PM', prio: m ? prio.has(m[1]) : false, dem: n };
  }).sort((a, b) => b.dem - a.dem);
}

function montarDados(diaPedido, dePedido, atePedido, modPedido, visaoPedido, lojaPedido) {
  // mod: só os pedidos de uma modalidade (Super Expressa, Expressa, Econômica); vazio = todas
  const mod = ORDEM_MOD.includes(modPedido) ? modPedido : null;
  const pgm = visaoPedido === 'pgm';
  // loja: ids de merchant separados por vírgula; vazio = grupo inteiro
  const ids = /^\d+(,\d+)*$/.test(lojaPedido || '') ? new Set(lojaPedido.split(',')) : null;
  const dDe = (d) => { let x = pgm ? visaoPgm(historico[d]) : historico[d]; if (ids) x = filtrarLojas(x, ids); return mod ? filtrarModalidade(x, mod) : x; };
  const lista = Object.keys(historico).sort().reverse();
  let de = ehData(dePedido) ? dePedido : null, ate = ehData(atePedido) ? atePedido : null;
  if (de && ate && de > ate) [de, ate] = [ate, de];
  const noPeriodo = de || ate ? lista.filter((d) => (!de || d >= de) && (!ate || d <= ate)).reverse() : [];
  const dia = historico[diaPedido] ? diaPedido : lista[0];
  const base = noPeriodo.length ? somarDias(noPeriodo.map(dDe)) : dia ? dDe(dia) : null;
  // o dia lido pela leitura ao vivo vale sobre o histórico carregado antes
  const porDia = { ...entregadoresHist.dias };
  for (const [d, h] of Object.entries(historico)) if (h.entregadores) porDia[d] = h.entregadores;
  return JSON.stringify({
    gerado_em: new Date().toISOString(),
    dias: lista.map((d) => ({ dia: d, fechado: !!historico[d].fechado })),
    atual: base ? comNomePrioritarias(analisarDia(base)) : null,
    periodoPedido: de || ate ? { de, ate, vazio: !noPeriodo.length } : null,
    modalidade: mod,
    lojasSel: ids ? [...ids] : [],
    lojasFiltro: ids || lojaPedido === '' ? lojasDoPeriodo(noPeriodo.length ? noPeriodo : dia ? [dia] : []) : undefined,
    visao: pgm ? 'pgm' : 'bee', diasSemBusca: pgm ? semPgm1(noPeriodo.length ? noPeriodo : [dia]) : 0, diasForaApi: pgm ? foraDaApi(noPeriodo.length ? noPeriodo : [dia]) : 0,
    entregadores: rankingEntregadores(porDia, hoje()),
    coletas: [...coletas].reverse().slice(0, 15),
    uso, kpiMinutos: KPI_MS / 60e3, buscaSegundos: BUSCA_MS / 1000,
    proximaConferencia: new Date(proximaConferencia()).toISOString(),
    coletando: lendo, erro: ultimoErro, semAcesso: !temAcesso(),
  });
}

// Análise de lojas: mesmo período do filtro De/Até; sem período, o dia mais recente.
// Mesmo período da Análise de lojas; `analisar` escolhe a análise (lojas ou cancelamentos).
// Nome de toda loja conhecida (histórico + cadastro do relatório de visitas): loja sem pedido no período
// continua aparecendo com o nome certo.
function catalogoNomes() {
  // 1482 Jacundá: cadastrada em 01/12/2026, prioritária antes do primeiro pedido
  const c = { 180471: '1482 - PAGUE MENOS - JACUNDÁ', ...(VISITAS?.nomesCadastro || {}) };
  for (const d of Object.values(historico)) for (const [id, l] of Object.entries(d.lojas)) c[id] = l.n;
  return c;
}

function montarLojas(dePedido, atePedido, loja, analisar = analisarLojas, deDia = (x) => x) {
  const lista = Object.keys(historico).sort();
  let de = ehData(dePedido) ? dePedido : null, ate = ehData(atePedido) ? atePedido : null;
  if (de && ate && de > ate) [de, ate] = [ate, de];
  let dias = de || ate ? lista.filter((d) => (!de || d >= de) && (!ate || d <= ate)) : [];
  const vazio = (de || ate) && !dias.length;
  if (!dias.length && lista.length) dias = [lista[lista.length - 1]];
  const r = dias.length ? analisar(dias.map((d) => deDia(historico[d])), /^\d+(,\d+)*$/.test(loja || '') ? loja : '', catalogoNomes()) : null;
  if (r && deDia === visaoPgm) { r.visao = 'pgm'; r.diasSemBusca = semPgm1(dias); r.diasForaApi = foraDaApi(dias); }
  return JSON.stringify({ gerado_em: new Date().toISOString(), primeiro: lista[0] || null, ultimo: lista[lista.length - 1] || null, periodoVazio: !!vazio, analise: r });
}

// Visitas externas: lojas visitadas do relatório (visitas.json) contra as lojas ativas do cadastro, com os
// números do período escolhido para cada loja. Não visitadas vêm das que mais cancelam para as que menos cancelam.
const VISITAS = lerJson(path.join(DIR, 'visitas.json'), null);
function montarVisitas(dePedido, atePedido) {
  if (!VISITAS) return JSON.stringify({ visitas: null });
  const lista = Object.keys(historico).sort();
  let de = ehData(dePedido) ? dePedido : null, ate = ehData(atePedido) ? atePedido : null;
  if (de && ate && de > ate) [de, ate] = [ate, de];
  let dias = de || ate ? lista.filter((d) => (!de || d >= de) && (!ate || d <= ate)) : [];
  if (!dias.length && lista.length) dias = [lista[lista.length - 1]];
  const a = dias.length ? analisarDia(somarDias(dias.map((d) => historico[d]))) : null;
  const linha = Object.fromEntries((a?.lojas || []).map((l) => [l.id, l]));
  const nomes = { ...VISITAS.nomesCadastro };
  for (const d of Object.values(historico)) for (const [id, l] of Object.entries(d.lojas)) nomes[id] = l.n;
  const visit = new Map(VISITAS.visitadas.map((v) => [String(v.id), v]));
  const inativas = new Set(VISITAS.inativas.map(String));
  const ids = [...new Set([...LOJAS_CADASTRO.map(String), ...visit.keys()])].filter((id) => !inativas.has(id));
  const PRIO = ['678', '7300', '933', '495', '890', '7362', '839', '7356', '63', '715', '7515', '283', '51', '237', '7192', '1408', '1268', '616', '649', '7190', '7272', '938', '611', '7201', '912', '7357', '1482', '47', '843', '25', '850', '7207', '31', '7137', '7060'];
  const lojas = ids.map((id) => {
    const n = nomes[id] || 'Loja ' + id, m = n.match(/^\s*(\d+)\s*-\s*(PAGUE MENOS|EXTRAFARMA)\s*-\s*(.+?)\s*$/i);
    const l = linha[id], v = visit.get(id);
    return { id, nome: n, num: m ? m[1] : '', band: /EXTRAFARMA/i.test(n) ? 'EF' : 'PM', bairro: m ? m[3] : n.replace(/^.*PAGUE MENOS\s*/i, '').trim() || n,
      prio: m ? PRIO.includes(m[1]) : false, visitada: !!v,
      dem: l?.dem || 0, fin: l?.fin || 0, canc: l?.canc || 0, taxaCanc: l?.taxaCanc ?? null, cOp: l?.cOp || 0, pctOp: l?.pctOp ?? null, otd: l?.otd ?? null,
      relatorio: v?.relatorio || null, motivo: v?.motivo || null };
  });
  return JSON.stringify({ gerado_em: new Date().toISOString(), de: dias[0] || null, ate: dias[dias.length - 1] || null,
    meta: { titulo: VISITAS.titulo, fonte: VISITAS.fonte, periodoVisitas: VISITAS.periodoVisitas, responsavel: VISITAS.responsavel, periodoAnalisado: VISITAS.periodoAnalisado, periodoMotivos: VISITAS.periodoMotivos, qtdCabecalho: VISITAS.qtdCabecalho, inativas: VISITAS.inativas.length },
    problemas: VISITAS.problemas, responsaveis: VISITAS.responsaveis, lojas });
}

// Black Friday: volumetria esperada da planilha da Pague Menos (blackfriday.json) contra os pedidos Bee.
// A planilha traz o volume total da loja (todos os canais); para a Bee vale a previsão = pedidos Bee habituais
// (8 dias fechados antes da semana) + "pedidos no app" da planilha. Alcance = Bee na semana ÷ previsão Bee.
const BLACK = lerJson(path.join(DIR, 'blackfriday.json'), null);
function montarBlack() {
  if (!BLACK) return JSON.stringify({ black: null });
  const lista = Object.keys(historico).sort(), d0 = BLACK.inicio, d1 = BLACK.fim, hj = hoje();
  // janela habitual: os 8 dias fechados antes da semana; antes disso, os 8 últimos dias fechados que existem
  const antes = lista.filter((d) => d < d0 && d < hj && historico[d].fechado);
  const baseDias = antes.slice(-BLACK.dias);
  const semana = lista.filter((d) => d >= d0 && d <= d1);
  const somaLojas = (dias) => {
    const t = {};
    for (const d of dias) for (const [id, l] of Object.entries(historico[d].lojas)) { const x = (t[id] ||= { dem: 0, fin: 0, canc: 0 }); x.dem += l.dem; x.fin += l.fin; x.canc += l.canc; }
    return t;
  };
  const base = somaLojas(baseDias), sem = somaLojas(semana);
  // dias decorridos da semana (hoje conta pela fração do dia em Fortaleza)
  const agora = new Date(), hora = Number(agora.toLocaleString('en-GB', { timeZone: 'America/Fortaleza', hour: '2-digit', hour12: false })) + agora.getMinutes() / 60;
  const fechados = semana.filter((d) => d < hj).length, decorridos = Math.min(BLACK.dias, fechados + (semana.includes(hj) ? hora / 24 : 0));
  const estado = hj < d0 ? 'antes' : hj > d1 ? 'depois' : 'durante';
  const lojas = BLACK.lojas.map((l) => {
    const b = base[l.id] || { dem: 0 }, w = sem[l.id] || { dem: 0, fin: 0, canc: 0 };
    const previstoBee = b.dem + l.app;
    return { ...l, beeBase: b.dem, previstoBee, beeSemana: w.dem, beeFin: w.fin, beeCanc: w.canc,
      previstoAteAgora: Math.round(previstoBee * (decorridos / BLACK.dias) * 10) / 10 };
  });
  const porDia = semana.map((d) => {
    let dem = 0, fin = 0, canc = 0;
    for (const l of BLACK.lojas) { const x = historico[d].lojas[l.id]; if (x) { dem += x.dem; fin += x.fin; canc += x.canc; } }
    return { dia: d, dem, fin, canc, parcial: d === hj };
  });
  return JSON.stringify({ gerado_em: agora.toISOString(), fonte: BLACK.fonte, diretoria: BLACK.diretoria, inicio: d0, fim: d1, dias: BLACK.dias, hoje: hj, estado, decorridos: Math.round(decorridos * 100) / 100,
    base: { de: baseDias[0] || null, ate: baseDias[baseDias.length - 1] || null, dias: baseDias.length, antesDaSemana: baseDias.length === BLACK.dias && baseDias[baseDias.length - 1] === somaDias(d0, -1) }, porDia, lojas });
}

// Evolução da demanda: pedidos, finalizadas e canceladas de cada loja, dia a dia, no período do filtro.
// A página agrupa por dia, semana, quinzena ou mês e calcula crescimento e queda; aqui só os contadores.
// Mês a mês, por loja: [pedidos, finalizadas, canceladas, depois, por modalidade, pedidos, finalizadas, canceladas,
// base do OTD, no prazo Bee, no prazo do cliente]. O resumo de cada dia fica em memória até o dia ser relido.
const EPS_OTD = 0.0011; // os tempos são gravados com 3 casas
const resumoDia = new Map();
function resumirDia(d) {
  const guardado = resumoDia.get(d.dia);
  if (guardado?.fonte === d) return guardado.lojas;
  const lojas = {};
  for (const r of d.pedidos || []) {
    const x = (lojas[r[P.loja]] ||= Array(3 + 6 * ORDEM_MOD.length).fill(0));
    const f = r[P.st] === 'F', c = r[P.st] === 'C', k = ORDEM_MOD.indexOf(r[P.mod]);
    x[0]++; if (f) x[1]++; else if (c) x[2]++;
    if (k < 0) continue;
    const b = 3 + 6 * k, bee = PRAZO_MOD[r[P.mod]], cli = PRAZO_CLIENTE[r[P.mod]], t = tempoOtd(r);
    x[b]++; if (f) x[b + 1]++; else if (c) x[b + 2]++;
    if (f && bee && t != null) { x[b + 3]++; if (t <= bee + EPS_OTD) x[b + 4]++; if (t <= cli + EPS_OTD) x[b + 5]++; }
  }
  resumoDia.set(d.dia, { fonte: d, lojas });
  return lojas;
}
function montarMensal() {
  const meses = {}, lojas = {};
  for (const dia of Object.keys(historico).sort()) {
    const m = (meses[dia.slice(0, 7)] ||= { mes: dia.slice(0, 7), de: dia, ate: dia, dias: 0 });
    m.ate = dia; m.dias++;
    for (const [id, v] of Object.entries(resumirDia(historico[dia]))) {
      const x = ((lojas[id] ||= {})[m.mes] ||= Array(v.length).fill(0));
      for (let i = 0; i < v.length; i++) x[i] += v[i];
    }
  }
  return { meses: Object.values(meses), mods: ORDEM_MOD.map((m) => ({ mod: m, bee: PRAZO_MOD[m] || null, cliente: PRAZO_CLIENTE[m] || null })), lojas };
}

const PRIO_NUMS = () => new Set(PRIORITARIAS);
function montarEvoLojas(dePedido, atePedido) {
  const lista = Object.keys(historico).sort();
  let de = ehData(dePedido) ? dePedido : null, ate = ehData(atePedido) ? atePedido : null;
  if (de && ate && de > ate) [de, ate] = [ate, de];
  let dias = de || ate ? lista.filter((d) => (!de || d >= de) && (!ate || d <= ate)) : [];
  if (!dias.length && lista.length) dias = lista.slice(-30);
  const cat = catalogoNomes(), prio = PRIO_NUMS(), lojas = {};
  dias.forEach((d, i) => {
    for (const [id, l] of Object.entries(historico[d].lojas)) {
      const x = (lojas[id] ||= { dem: Array(dias.length).fill(0), fin: Array(dias.length).fill(0), canc: Array(dias.length).fill(0) });
      x.dem[i] = l.dem; x.fin[i] = l.fin; x.canc[i] = l.canc;
    }
  });
  const info = (id) => { const n = cat[id] || 'Loja ' + id, m = n.match(/^\s*(\d+)\s*-\s*(PAGUE MENOS|EXTRAFARMA)\s*-\s*(.+?)\s*$/i); return { id, nome: n, num: m ? m[1] : '', band: /EXTRAFARMA/i.test(n) ? 'EF' : 'PM', bairro: m ? m[3] : n, prio: m ? prio.has(m[1]) : false }; };
  for (const id of IDS_PRIORITARIAS) lojas[id] ||= { dem: Array(dias.length).fill(0), fin: Array(dias.length).fill(0), canc: Array(dias.length).fill(0) };
  return JSON.stringify({ gerado_em: new Date().toISOString(), hoje: hoje(), dias, primeiro: lista[0] || null,
    mensal: montarMensal(),
    lojas: Object.entries(lojas).map(([id, x]) => ({ ...info(id), ...x })) });
}

// ---------------------------------------------------------------------- web
const clientes = new Set();
function emitir(evento) { for (const c of clientes) c.write(evento ? `event: ${evento}\ndata: 1\n\n` : 'data: atualizado\n\n'); }
setInterval(() => { for (const c of clientes) c.write(': ping\n\n'); }, 25e3).unref();

const HTML = 'text/html; charset=utf-8';
const ESTATICOS = { '/': ['index.html', HTML], '/index.html': ['index.html', HTML], '/bee.png': ['bee.png', 'image/png'], '/logo-pm.webp': ['logo-pm.webp', 'image/webp'], '/logo-ef.webp': ['logo-ef.webp', 'image/webp'] };
http.createServer((req, res) => {
  if (!autorizar(req, res)) return;
  const url = new URL(req.url, 'http://x');
  const est = ESTATICOS[url.pathname];
  if (est) {
    res.writeHead(200, { 'Content-Type': est[1], 'Cache-Control': TEM_LOGIN ? 'private, no-cache' : 'no-cache' });
    return fs.createReadStream(path.join(DIR, 'public', est[0])).pipe(res);
  }
  if (url.pathname === '/api/dados') {
    res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
    return res.end(montarDados(url.searchParams.get('dia'), url.searchParams.get('de'), url.searchParams.get('ate'), url.searchParams.get('mod'), url.searchParams.get('visao'), url.searchParams.get('loja')));
  }
  if (url.pathname === '/api/lojas') {
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
    // visao=cliente: OTD e faixas contra o prazo do cliente (60, 120 e 240 min) em vez do prazo Bee
    // visao=pgm: ponta 1 desde o início da busca e Super Expressa com 20 + 20 min (marca de 40 min nas barras)
    const visao = url.searchParams.get('visao'), cliente = visao === 'cliente', pgm = visao === 'pgm';
    const prazos = cliente ? PRAZO_CLIENTE : pgm ? { ...PRAZO_MOD, 'Super Expressa': 2 * PGM_PONTA } : undefined;
    return res.end(montarLojas(url.searchParams.get('de'), url.searchParams.get('ate'), url.searchParams.get('loja'), (d, l, c) => analisarLojas(d, l, prazos, c), pgm ? visaoPgm : undefined));
  }
  if (url.pathname === '/api/evolucao-lojas') {
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
    return res.end(montarEvoLojas(url.searchParams.get('de'), url.searchParams.get('ate')));
  }
  if (url.pathname === '/api/black') {
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
    return res.end(montarBlack());
  }
  if (url.pathname === '/api/visitas') {
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
    return res.end(montarVisitas(url.searchParams.get('de'), url.searchParams.get('ate')));
  }
  if (url.pathname === '/api/cancelamentos') {
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
    return res.end(montarLojas(url.searchParams.get('de'), url.searchParams.get('ate'), url.searchParams.get('loja'), analisarCancelamentos));
  }
  if (url.pathname === '/api/evolucao') {
    res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
    return res.end(respostaEvolucao(url.searchParams.get('ate')));
  }
  if (url.pathname === '/api/buscando') {
    res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
    return res.end(JSON.stringify(buscando));
  }
  if (url.pathname === '/api/proximos') {
    const json = (st, o) => { res.writeHead(st, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' }); res.end(JSON.stringify(o)); };
    const pedido = url.searchParams.get('pedido') || '';
    if (!/^\d{1,12}$/.test(pedido)) return json(400, { erro: 'Pedido inválido.' });
    return void entregadoresProximos(pedido).then(async (r) => {
      if (!r) return json(404, { erro: 'Esta entrega não está mais aberta nas lojas prioritárias.' });
      const { reqs, ...resto } = r;
      if (reqs.total) somarProximos(reqs);
      // Só entrega buscando recebe oferta. Basta o Radar responder: se ele ainda não leu a entrega (404),
      // o envio espera por ela; a lista de quem já recebeu só existe depois dessa leitura.
      resto.whatsappAtivo = false;
      if (r.buscando && !r.semColeta) {
        try {
          const q = await noRadar('/api/proximos?pedido=' + pedido);
          if (q.ok || q.status === 404) resto.whatsappAtivo = true;
          if (q.ok) {
            const enviados = new Set(((await q.json()).lista || []).filter((e) => e.whatsappEnviado).map((e) => String(e.id)));
            resto.lista = resto.lista.map((e) => ({ ...e, whatsappEnviado: enviados.has(String(e.id)) }));
          }
        } catch (e) { log('Radar indisponível para o WhatsApp:', String(e?.message || e).slice(0, 100)); }
      }
      json(200, resto);
    }).catch((e) => { log('entregadores próximos falharam:', String(e?.message || e).slice(0, 160)); json(502, { erro: 'Não foi possível ler os entregadores agora. Tente de novo em instantes.' }); });
  }
  if (url.pathname === '/api/whatsapp' && req.method === 'POST') {
    const json = (st, o) => { res.writeHead(st, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' }); res.end(JSON.stringify(o)); };
    let corpo = '', grande = false;
    req.on('data', (c) => { corpo += c; if (corpo.length > 2048) { grande = true; req.destroy(); } });
    req.on('end', async () => {
      if (grande) return;
      let d;
      try { d = JSON.parse(corpo); } catch { return json(400, { erro: 'Pedido inválido.' }); }
      if (!/^\d{1,12}$/.test(String(d.pedido)) || !/^\d{1,12}$/.test(String(d.entregador))) return json(400, { erro: 'Pedido inválido.' });
      if (!pedidoBuscando(d.pedido)) return json(404, { erro: 'Esta entrega não está mais buscando entregador.' });
      try {
        // O Radar lê o alerta a cada minuto, em outro horário: enquanto a entrega seguir buscando aqui e
        // ele ainda não a tiver lido, tenta de novo. Ele confere a entrega e a distância e espera a
        // confirmação do envio (até 24 s). Nada sai enquanto ele responde que não conhece a entrega.
        const limite = Date.now() + ESPERA_RADAR_MS;
        for (;;) {
          const r = await noRadar('/api/whatsapp', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ pedido: d.pedido, entregador: d.entregador }) }, 40000);
          const j = await r.json();
          const naoLeu = r.status === 404 && /não está mais buscando/i.test(j.erro || '');
          if (!naoLeu || !pedidoBuscando(d.pedido) || Date.now() > limite) return json(r.status, j);
          await new Promise((s) => setTimeout(s, 5000));
        }
      } catch (e) {
        log('WhatsApp pelo Radar falhou:', String(e?.message || e).slice(0, 100));
        json(502, { erro: 'Sem resposta do Radar. Confira no GHL antes de tentar de novo.' });
      }
    });
    return;
  }
  if (url.pathname === '/api/eventos') {
    res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive' });
    res.write(': conectado\n\n');
    clientes.add(res);
    return req.on('close', () => clientes.delete(res));
  }
  res.writeHead(404).end();
}).listen(PORT, '0.0.0.0', async () => {
  log(`Painel Pague Menos em http://localhost:${PORT} — ${Object.keys(historico).length} dia(s) em cache · indicadores a cada ${KPI_MS / 60e3} min · buscando a cada ${BUSCA_MS / 1000} s · login ${TEM_LOGIN ? 'ativo' : 'desligado'}`);
  if (!temAcesso()) return log('sem acesso à API no .env: rode configurar-acesso.ps1');
  agendarConferencia();
  lerBuscandoAgora();
  setInterval(lerBuscandoAgora, BUSCA_MS);
  await lerIndicadores();
  setInterval(lerIndicadores, KPI_MS);
  await atualizarVersao();
  await completarHistorico();
  relerAbertos();
  await completarEntregadores();
  setInterval(completarEntregadores, 6 * 3600e3).unref();
});
