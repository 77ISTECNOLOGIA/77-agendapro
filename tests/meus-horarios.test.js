// "Meus horários" (link do cliente): aba Próximos x Histórico, filtro de mês e cancelados escondidos.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const app = fs.readFileSync(path.join(__dirname, '..', 'js', 'app.js'), 'utf8').replace(/\r\n/g, '\n');
const html = fs.readFileSync(path.join(__dirname, '..', 'index.html'), 'utf8');

const ini = app.indexOf('const STATUS_EM_ABERTO'), fim = app.indexOf('const nomeDoMes');
assert.ok(ini >= 0 && fim > ini);
const ctx = vm.createContext({ Set, String, Number });
vm.runInContext(app.slice(ini, fim) + '\nthis.separar = separarMeusAgendamentos;', ctx);

const ag = (id, dataChave, status = 'confirmado', horario = '10:00') => ({ id, dataChave, status, horario });
const LISTA = [
  ag('dez', '2026-12-03', 'aguardando_sinal'),
  ag('hoje', '2026-11-28'),
  ag('amanha', '2026-11-29', 'sinal_informado'),
  ag('feito', '2026-11-21', 'concluido'),
  ag('velho-aberto', '2026-11-06'),                                    // passou e o dono não deu baixa
  ag('cancelado-nov', '2026-11-10', 'cancelado'),
  ag('outubro', '2026-10-15', 'concluido'),
  ag('cancelado-futuro', '2026-12-20', 'cancelado')
];
const HOJE = '2026-11-28';
const ids = (l) => Array.from(l, (a) => a.id);
const separar = (o = {}) => ctx.separar(LISTA, { hojeChave: HOJE, mes: '', mostrarCancelados: false, ...o });

test('Próximos: o que ainda vai acontecer, de QUALQUER mês, do mais perto para o mais longe; sem cancelados', () => {
  assert.deepEqual(ids(separar().proximos), ['hoje', 'amanha', 'dez']);
});

test('Histórico: começa no mês atual, mais recente primeiro, sem cancelados; o que passou sem baixa também entra', () => {
  const r = separar();
  assert.equal(r.mes, '2026-11');
  assert.deepEqual(ids(r.historico), ['feito', 'velho-aberto']);
  assert.deepEqual(Array.from(r.meses), ['2026-11', '2026-10']);          // dezembro só tem um cancelado: nem aparece
});

test('Histórico: filtro de mês e "mostrar cancelados"', () => {
  assert.deepEqual(ids(separar({ mes: '2026-10' }).historico), ['outubro']);
  const c = separar({ mostrarCancelados: true });
  assert.deepEqual(ids(c.historico), ['feito', 'cancelado-nov', 'velho-aberto']);
  assert.ok(Array.from(c.meses).includes('2026-12'));
  assert.deepEqual(ids(separar({ mostrarCancelados: true, mes: '2026-12' }).historico), ['cancelado-futuro']);
  assert.equal(separar({ mes: '2026-12' }).mes, '2026-11');              // mês que deixou de existir: volta ao atual
});

test('sem agendamentos: listas vazias e o mês atual como única opção', () => {
  const r = ctx.separar([], { hojeChave: HOJE, mes: '', mostrarCancelados: false });
  assert.equal(r.proximos.length, 0); assert.equal(r.historico.length, 0);
  assert.deepEqual(Array.from(r.meses), ['2026-11']);
});

test('tela: abas, filtros e o botão destacado de "ver meus horários" existem e estão ligados', () => {
  for (const id of ['aba-proximos', 'meus-filtros', 'meus-mes', 'meus-cancelados', 'lista-meus-agendamentos']) assert.ok(html.includes('id="' + id + '"'), id);
  assert.match(html, /<button id="btn-meus-agendamentos" class="btn" type="button">Ver meus horários/);
  assert.ok(app.includes('ligarFiltrosMeusAgendamentos();'));
  assert.ok(app.includes("state.meusFiltro = { aba: 'proximos', mes: '', cancelados: false };"));
});
