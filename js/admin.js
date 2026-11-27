// ========================================
// 77 AGENDAPRO — Painel Admin
// ========================================

import { db } from './firebase-config.js';
import { toast } from './toast.js';
import { ligarBuscaCep, UFS } from './cep.js';
import { urlMapa, consultaMapa, pausaDoDia, validarPausaDia, permissoesDe, papelDe as papelNomeDe, clientesDosAgendamentos, servicoParaProfissional, precosProfissionalValidos, temPrecoPorProfissional, minutosLembrete, calcularLembreteAppEm } from './utils.js';
import { escapeHtml, adicionarMostrarSenha, profissionalRealizaServico, calcularVinculosProfissional, atendimentosParaResolver, periodoPronto, resumoPeriodo, fotoServicoValida } from './utils.js';
import { aplicarTema, resetarTema } from './vocabulario.js';
import {
  initializeApp,
  getApp
} from "https://www.gstatic.com/firebasejs/10.12.0/firebase-app.js";
import {
  getAuth,
  signInWithEmailAndPassword,
  signOut,
  onAuthStateChanged,
  sendPasswordResetEmail
} from "https://www.gstatic.com/firebasejs/10.12.0/firebase-auth.js";
import {
  doc,
  collection,
  getDoc,
  getDocs,
  setDoc,
  updateDoc,
  deleteDoc,
  deleteField,
  addDoc,
  writeBatch,
  onSnapshot,
  query,
  where
} from "https://www.gstatic.com/firebasejs/10.12.0/firebase-firestore.js";

const auth = getAuth(getApp());

// O pacote de notificações push é grande e só serve quando o aparelho vai (ou já está) recebendo
// avisos: é baixado sob demanda, e não a cada abertura do painel.
const carregarMessaging = () => import("https://www.gstatic.com/firebasejs/10.12.0/firebase-messaging.js");

// QR Code (Configurações): biblioteca de terceiros baixada só quando a aba é aberta.
let promessaQR = null;
function carregarQRCode() {
  if (typeof QRCode !== 'undefined') return Promise.resolve();
  if (!promessaQR) {
    promessaQR = new Promise((ok, erro) => {
      const s = document.createElement('script');
      s.src = 'https://cdn.jsdelivr.net/npm/qrcodejs@1.0.0/qrcode.min.js';
      s.onload = ok;
      s.onerror = () => { promessaQR = null; erro(new Error('QR Code indisponível')); };
      document.head.appendChild(s);
    });
  }
  return promessaQR;
}

// Último negócio deste usuário, guardado neste aparelho. É só um PALPITE para começar a baixar os dados
// em paralelo com a confirmação do vínculo; quem manda é o banco (as regras do Firestore negam o que não for dele).
function lerVinculoGuardado(uid) {
  try {
    const v = localStorage.getItem('ap_vinculo_' + uid);
    return /^[a-z0-9]+(-[a-z0-9]+)*$/.test(v || '') ? v : null;
  } catch (_) { return null; }
}
function guardarVinculo(uid, barbeariaId) {
  try {
    if (barbeariaId) localStorage.setItem('ap_vinculo_' + uid, barbeariaId);
    else localStorage.removeItem('ap_vinculo_' + uid);
  } catch (_) { /* sem armazenamento: só perde a otimização */ }
}

// Papel (permissões + profissional) deste usuário, também guardado como palpite: sem ele não dá para saber COMO
// consultar (quem não vê tudo precisa filtrar por profissional), então sem palpite de papel nada começa em paralelo.
function lerPapelGuardado(uid) {
  try {
    const p = JSON.parse(localStorage.getItem('ap_papel_' + uid) || 'null');
    if (p && typeof p.verTodos === 'boolean' && typeof p.gerirNegocio === 'boolean' && typeof p.papel === 'string') return { verTodos: p.verTodos, gerirNegocio: p.gerirNegocio, profissionalId: String(p.profissionalId || ''), papel: p.papel };
  } catch (_) { /* sem armazenamento */ }
  return null;
}
function guardarPapel(uid, papel) {
  try { localStorage.setItem('ap_papel_' + uid, JSON.stringify(papel)); } catch (_) { /* só perde a otimização */ }
}
// Diagnóstico de abertura: guarda neste aparelho os tempos das últimas 8 aberturas (e o motivo, se falhou) na chave ap_diag.
// Serve para descobrir ONDE o tempo vai quando o painel demora ou falha (lido no console: localStorage.ap_diag).
function anotarAbertura(dados) {
  try {
    const lista = JSON.parse(localStorage.getItem('ap_diag') || '[]');
    lista.push({ quando: new Date().toISOString(), ...dados });
    localStorage.setItem('ap_diag', JSON.stringify(lista.slice(-8)));
  } catch (_) { /* sem armazenamento: sem diagnóstico */ }
}

function papelDe(usuario) { return { ...permissoesDe(usuario), profissionalId: String((usuario && usuario.profissionalId) || ''), papel: papelNomeDe(usuario) }; }
function mesmoPapel(a, b) { return !!a && !!b && a.verTodos === b.verTodos && a.gerirNegocio === b.gerirNegocio && a.profissionalId === b.profissionalId && a.papel === b.papel; }

// Chave gerada no Firebase Console > Configurações > Cloud Messaging > Certificados push da Web
const VAPID_KEY = 'BBDdf4Estwxij9B1m3R7jZCrNNMul4EcIjAYJ9-Xw-8mgebCIgGwCUfPdYBko7scsVQ6VxMefFBYORQv9mzLYl4';

// ========================================
// ESTADO GLOBAL
// ========================================
const state = {
  user: null,
  barbeariaId: null,
  papel: { verTodos: true, gerirNegocio: true, profissionalId: '', papel: 'dono' },
  equipeAtiva: undefined,   // o dono já respondeu "tenho equipe"? (undefined = ainda não respondeu)
  barbearia: null,
  negocioExiste: false,
  appPronto: false,        // true depois de mostrarApp(): antes disso os acompanhamentos em tempo real não redesenham nada
  servicos: {},
  profissionais: {},
  agendamentos: {},
  clientes: {},

  viewAtual: 'dashboard',
  agendaDataAtual: new Date(),
  filtroProfissional: 'todos',
  filtroStatus: 'todos',

  listeners: []
};

// ========================================
// UTILS
// ========================================
const $ = (sel) => document.querySelector(sel);
// Array de verdade (e não NodeList): NodeList não tem .map/.filter/.reduce e quebrava em silêncio
const $$ = (sel) => Array.from(document.querySelectorAll(sel));

function formatarMoeda(v) { return `R$ ${(v || 0).toFixed(2).replace('.', ',')}`; }
function dataParaChave(d) {
  const a = d.getFullYear(), m = String(d.getMonth() + 1).padStart(2, '0'), dia = String(d.getDate()).padStart(2, '0');
  return `${a}-${m}-${dia}`;
}
function chaveParaData(chave) {
  const [a, m, d] = chave.split('-').map(Number);
  return new Date(a, m - 1, d);
}
function minutosParaHora(min) {
  const h = Math.floor(min / 60), m = min % 60;
  return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}`;
}
function horaParaMinutos(h) {
  const [hh, mm] = h.split(':').map(Number);
  return hh * 60 + mm;
}
function formatarDataLonga(d) {
  const dias = ['Domingo', 'Segunda-feira', 'Terça-feira', 'Quarta-feira', 'Quinta-feira', 'Sexta-feira', 'Sábado'];
  const meses = ['jan', 'fev', 'mar', 'abr', 'mai', 'jun', 'jul', 'ago', 'set', 'out', 'nov', 'dez'];
  return `${dias[d.getDay()]}, ${d.getDate()} de ${meses[d.getMonth()]}`;
}
function diasDaSemana() {
  return ['domingo', 'segunda', 'terca', 'quarta', 'quinta', 'sexta', 'sabado'];
}
// Avatar redondo dos cartões: foto (se houver) ou as iniciais
function avatarCartao(foto, nome, estiloIniciais) {
  if (fotoServicoValida(foto)) return `<div class="item-card-emoji"><img src="${foto}" alt="" class="item-card-foto"></div>`;
  return `<div class="item-card-emoji" style="${estiloIniciais}">${escapeHtml(iniciais(nome))}</div>`;
}

function iniciais(nome) {
  return (nome || '?').split(' ').slice(0, 2).map(n => n[0]).join('').toUpperCase();
}
function formatarWhatsapp(num) {
  if (!num) return '';
  const d = String(num).replace(/\D/g, '');
  if (d.length === 13) return `(${d.slice(2, 4)}) ${d.slice(4, 9)}-${d.slice(9, 13)}`;
  if (d.length === 11) return `(${d.slice(0, 2)}) ${d.slice(2, 7)}-${d.slice(7, 11)}`;
  return num;
}

// ========================================
// AUTENTICAÇÃO
// ========================================
function inicializarAuth() {
  adicionarMostrarSenha($('#login-senha'));
  onAuthStateChanged(auth, async (user) => {
    if (user) {
      state.user = user;
      const inicio = Date.now(), tempos = {};
      try {
        // O banco fica nos EUA: cada ida e volta custa ~150–250 ms, então o que vai em fila custa caro.
        // Com o palpite da última visita, os dados já começam a chegar EM PARALELO com a confirmação do vínculo;
        // sem palpite (1ª vez neste aparelho), começam logo depois dela. Os dados são baixados UMA vez só
        // (antes eram baixados por inteiro e, em seguida, de novo pelos acompanhamentos em tempo real).
        const palpite = lerVinculoGuardado(user.uid);
        const papelPalpite = lerPapelGuardado(user.uid);
        let prontos = null;
        if (palpite && papelPalpite) {
          state.barbeariaId = palpite;
          state.papel = papelPalpite;
          prontos = ativarListenersTempoReal();
          prontos.catch(() => {});                 // palpite errado: tratado logo abaixo
        }
        const snap = await Promise.race([
          getDoc(doc(db, 'usuarios', user.uid)),
          new Promise((_, rej) => setTimeout(() => { const e = new Error('vínculo'); e.code = 'tempo-esgotado'; e.faltam = 'vínculo do usuário'; rej(e); }, 20000))
        ]);
        if (!snap.exists()) {
          desativarListeners();
          guardarVinculo(user.uid, null);
          await signOut(auth);
          mostrarLogin('Usuário sem barbearia vinculada. Contate o suporte.');
          return;
        }
        const userData = snap.data();
        tempos.vinculoMs = Date.now() - inicio;
        state.dadosCarregados = false;
        const papelReal = papelDe(userData);
        if (!palpite || !papelPalpite || userData.barbeariaId !== palpite || !mesmoPapel(papelReal, papelPalpite)) {   // 1ª visita neste aparelho, ou o vínculo/papel mudou
          state.barbeariaId = userData.barbeariaId;
          state.papel = papelReal;
          prontos = ativarListenersTempoReal();
        }
        state.equipeAtiva = userData.equipeAtiva;
        guardarVinculo(user.uid, userData.barbeariaId);
        guardarPapel(user.uid, papelReal);
        tempos.palpite = !!(palpite && papelPalpite);
        await prontos;                               // 1º retrato de negócio, serviços, profissionais, agendamentos e clientes
        tempos.dadosMs = Date.now() - inicio;
        if (!state.negocioExiste) throw new Error('Barbearia não encontrada');
        aplicarTema(state.barbearia.tipoNegocio);
        $('#sidebar-barbearia').textContent = state.barbearia.nome || '—';
        renderizarUserInfo(userData);
        aplicarPermissoesNaTela();
        mostrarApp();
        avisarSituacaoConta();
        await renderizarTudo();
        state.dadosCarregados = true;
        tratarLinkDeNotificacao();                   // aberto pelo toque numa notificação: já mostra o agendamento
        anotarAbertura({ ok: true, ...tempos, totalMs: Date.now() - inicio });
        // O que não é preciso para ver a tela fica para depois que ela já apareceu
        setTimeout(() => {
          if (state.papel.verTodos) { renovarHorariosFixos(); carregarRetornos(); }   // reforço da rotina diária (no máximo 1x a cada 4 h por aparelho)
          ouvirNotificacoesEmPrimeiroPlano();
          atualizarServiceWorker();
        }, 1500);
      } catch (err) {
        desativarListeners();
        console.error('Erro ao carregar usuário:', err);
        anotarAbertura({ ok: false, ...tempos, totalMs: Date.now() - inicio, erro: (err && (err.code || err.message)) || 'desconhecido', faltam: err && err.faltam });
        const motivo = err && err.code === 'tempo-esgotado' ? ' O banco não respondeu (' + err.faltam + '). Verifique a internet e tente de novo.'
          : err && err.code === 'permission-denied' ? ' Sem permissão de leitura. Fale com o suporte.' : '';
        const detalhe = ' [' + ((err && (err.code || err.message)) || 'erro') + (err && err.faltam ? ': ' + err.faltam : '') + ' · ' + Math.round((Date.now() - inicio) / 1000) + ' s]';   // para me passar o que aconteceu
        mostrarLogin('Erro ao carregar dados.' + (motivo || ' Tente novamente.') + detalhe);
      }
    } else {
      state.dadosCarregados = false;
      state.appPronto = false;
      desativarListeners();
      mostrarLogin();
    }
  });

  $('#form-login').addEventListener('submit', handleLogin);
  $('#btn-esqueci').addEventListener('click', handleEsqueciSenha);
  $('#btn-logout').addEventListener('click', handleLogout);
}

async function handleLogin(e) {
  e.preventDefault();
  const email = $('#login-email').value.trim();
  const senha = $('#login-senha').value;
  const btn = $('#btn-login');
  const erroEl = $('#erro-login');

  erroEl.classList.add('hidden');
  btn.disabled = true;
  btn.textContent = 'Entrando...';

  try {
    await signInWithEmailAndPassword(auth, email, senha);
  } catch (err) {
    console.error(err);
    let msg = 'Erro ao fazer login. Tente novamente.';
    if (err.code === 'auth/invalid-credential' || err.code === 'auth/wrong-password' || err.code === 'auth/user-not-found') {
      msg = 'Email ou senha incorretos.';
    } else if (err.code === 'auth/too-many-requests') {
      msg = 'Muitas tentativas. Tente em alguns minutos.';
    } else if (err.code === 'auth/invalid-email') {
      msg = 'Email inválido.';
    }
    erroEl.textContent = msg;
    erroEl.classList.remove('hidden');
    btn.disabled = false;
    btn.textContent = 'Entrar';
  }
}

async function handleEsqueciSenha() {
  const email = $('#login-email').value.trim();
  if (!email) {
    toast('Digite seu email primeiro', 'erro');
    return;
  }
  try {
    await sendPasswordResetEmail(auth, email);
    toast('Email de recuperação enviado!', 'sucesso');
  } catch (err) {
    toast('Erro ao enviar email. Verifique o endereço.', 'erro');
  }
}

// ========================================
// NOTIFICAÇÕES PUSH (FCM)
// ========================================
async function ativarNotificacoes() {
  const ehIOS = /iPad|iPhone|iPod/.test(navigator.userAgent);
  const ehStandalone = window.matchMedia('(display-mode: standalone)').matches || window.navigator.standalone === true;

  if (ehIOS && !ehStandalone) {
    toast('No iPhone as notificações só funcionam pelo ÍCONE do app: toque em Compartilhar → "Adicionar à Tela de Início", abra o AgendaPro pelo ícone, entre e ative por lá.', 'erro');
    return;
  }

  if (!('serviceWorker' in navigator) || !('Notification' in window)) {
    toast(ehIOS ? 'Este iPhone não suporta notificações de app. É preciso o iOS 16.4 ou mais novo.' : 'Seu navegador não suporta notificações push', 'erro');
    return;
  }

  if (Notification.permission === 'denied') {
    toast(ehIOS
      ? 'As notificações estão bloqueadas. Abra Ajustes do iPhone → Notificações → AgendaPro e permita.'
      : 'As notificações estão bloqueadas para este site. Clique no cadeado ao lado do endereço e permita "Notificações".', 'erro');
    return;
  }

  try {
    const permissao = await Notification.requestPermission();
    if (permissao !== 'granted') {
      toast('Você não permitiu as notificações. Toque de novo e escolha "Permitir".', 'erro');
      return;
    }

    const registration = await navigator.serviceWorker.register('/firebase-messaging-sw.js');
    await navigator.serviceWorker.ready;            // o iPhone precisa do worker ATIVO antes de gerar o token
    registration.update().catch(() => {});
    const { getMessaging, getToken } = await carregarMessaging();
    const messaging = getMessaging(getApp());
    const token = await getToken(messaging, {
      vapidKey: VAPID_KEY,
      serviceWorkerRegistration: registration
    });

    if (!token) {
      toast('Não foi possível gerar o token de notificação', 'erro');
      return;
    }

    // Salva o token deste dispositivo na lista, usando um ID fixo do navegador como chave
    // (não o token em si, que pode rotacionar e criar entradas duplicadas pro mesmo dispositivo).
    // Tokens ficam numa sub-coleção privada (antes ficavam no documento do negócio, legível por todos).
    const deviceId = obterDeviceId();
    const dispositivosRef = collection(db, 'barbearias', state.barbeariaId, 'dispositivos');
    await setDoc(doc(dispositivosRef, deviceId), { token, uid: state.user.uid, atualizadoEm: new Date().toISOString(), aparelho: descreverAparelho() });

    toast('Notificações ativadas neste aparelho! 🔔', 'sucesso');
    await carregarStatusNotificacoes();
    ouvirNotificacoesEmPrimeiroPlano();
  } catch (err) {
    console.error('Erro ao ativar notificações:', err);
    toast('Não foi possível ativar as notificações (' + (err.code || err.name || 'erro') + '). Tente de novo.', 'erro');
  }
}

// Gera (ou recupera) um ID fixo para este navegador/dispositivo, salvo localmente.
// Garante que reativar notificações no mesmo aparelho sempre atualiza a mesma entrada,
// mesmo que o token do Firebase mude.
function obterDeviceId() {
  let id = localStorage.getItem('agendapro_device_id');
  if (!id) {
    id = 'dev_' + Date.now().toString(36) + '_' + Math.random().toString(36).slice(2, 10);
    localStorage.setItem('agendapro_device_id', id);
  }
  return id;
}

// "iPhone · Safari", "Windows · Chrome"... — só pra o dono reconhecer cada aparelho na lista.
function descreverAparelho() {
  const ua = navigator.userAgent;
  const aparelho = /iPhone/.test(ua) ? 'iPhone' : /iPad/.test(ua) ? 'iPad' : /Android/.test(ua) ? 'Android'
    : /Windows/.test(ua) ? 'Windows' : /Macintosh/.test(ua) ? 'Mac' : /Linux/.test(ua) ? 'Linux' : 'Aparelho';
  const navegador = /Edg\//.test(ua) ? 'Edge' : /OPR\//.test(ua) ? 'Opera' : /Firefox/.test(ua) ? 'Firefox'
    : /Chrome|CriOS/.test(ua) ? 'Chrome' : /Safari/.test(ua) ? 'Safari' : 'navegador';
  const app = (window.matchMedia('(display-mode: standalone)').matches || window.navigator.standalone === true) ? ' (app)' : '';
  return aparelho + ' · ' + navegador + app;
}

// Lê os aparelhos registrados e atualiza o texto/botões da tela de Configurações.
async function carregarStatusNotificacoes() {
  try {
    const todos = collection(db, 'barbearias', state.barbeariaId, 'dispositivos');
    // cada pessoa só lê (e só mostra) os PRÓPRIOS aparelhos — nem o dono lê os do sócio
    const snap = await getDocs(query(todos, where('uid', '==', state.user.uid)));
    atualizarStatusNotificacoes(snap.size > 0, snap.size, snap.docs.map((d) => d.data().aparelho || 'Aparelho'));
  } catch (err) {
    console.error('Erro ao ler aparelhos de notificação:', err);
    atualizarStatusNotificacoes(false, 0);
  }
}

function atualizarStatusNotificacoes(ativo, totalDispositivos = 0, nomes = []) {
  const btn = $('#btn-ativar-notificacoes');
  const status = $('#status-notificacoes');
  const btnTeste = $('#btn-testar-notificacao');
  if (!btn) return;

  if (ativo) {
    btn.textContent = '🔔 Ativar neste dispositivo também';
    btn.disabled = false;
    if (status) {
      status.textContent = totalDispositivos + ' aparelho' + (totalDispositivos !== 1 ? 's' : '') + ' recebendo notificações' + (nomes.length ? ': ' + nomes.join(', ') : '');
      status.classList.remove('hidden');
    }
    if (btnTeste) btnTeste.classList.remove('hidden');
  } else {
    btn.textContent = '🔔 Ativar notificações push';
    btn.disabled = false;
    if (status) status.classList.add('hidden');
    if (btnTeste) btnTeste.classList.add('hidden');
  }
}

// Manda uma notificação de teste pra TODOS os aparelhos registrados e mostra o resultado.
async function enviarTesteNotificacao() {
  const btn = $('#btn-testar-notificacao');
  const textoOriginal = btn.textContent;
  btn.disabled = true;
  btn.textContent = 'Enviando…';
  try {
    const resp = await fetch('/api/testar-notificacao', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ idToken: await auth.currentUser.getIdToken() })
    });
    const dados = await resp.json().catch(() => ({}));
    if (!resp.ok) throw new Error(dados.erro || 'Não foi possível enviar o teste');

    if (dados.total === 0) {
      toast('Nenhum aparelho registrado ainda. Ative as notificações primeiro.', 'erro');
    } else if (dados.enviadas === dados.total) {
      toast('Teste enviado para ' + dados.enviadas + ' aparelho' + (dados.enviadas !== 1 ? 's' : '') + '! Confira se chegou.', 'sucesso');
    } else {
      toast('Enviado para ' + dados.enviadas + ' de ' + dados.total + ' aparelhos.' + (dados.removidos ? ' Aparelho(s) antigo(s) foram removidos — ative de novo neles.' : ''), 'erro');
    }
    if (dados.removidos) await carregarStatusNotificacoes();
  } catch (err) {
    toast(err.message || 'Erro ao enviar o teste', 'erro');
  } finally {
    btn.disabled = false;
    btn.textContent = textoOriginal;
  }
}

// Toque numa notificação de novo agendamento: vai pra Agenda no dia certo e abre os detalhes.
// Dois caminhos: (1) painel FECHADO → o navegador abre /admin?agendamento=ID (lido ao entrar);
// (2) painel JÁ ABERTO → o service worker avisa a página por mensagem ("notification-clicked").
// Com o painel FECHADO, o toque chega por DOIS caminhos quase juntos: a URL ?agendamento=ID (lida quando
// o painel termina de carregar) e a mensagem "notification-clicked" do service worker (que pode chegar
// ANTES de os dados carregarem). Os dois pedem a mesma coisa, então: esperam o painel carregar, não
// se repetem, e só avisam "não encontrei" depois de procurar de verdade (inclusive direto no banco,
// caso a lista em tempo real ainda não tenha o agendamento recém-criado).
async function abrirAgendamentoDaNotificacao(id) {
  if (!state.dadosCarregados) { state.notificacaoPendenteId = id; return; }   // ainda carregando: guarda e atende ao terminar

  const agora = Date.now();
  const ultima = state.ultimaNotificacao;
  if (ultima && ultima.id === id && agora - ultima.em < 8000) return;         // o mesmo toque chegando pelos dois caminhos
  state.ultimaNotificacao = { id, em: agora };

  let a = state.agendamentos[id];
  if (!a) {
    try {
      const snap = await getDoc(doc(db, 'barbearias', state.barbeariaId, 'agendamentos', id));
      if (snap.exists()) { a = snap.data(); state.agendamentos[id] = a; }
    } catch (err) { console.error('Erro ao buscar o agendamento da notificação:', err); }
  }
  if (!a) { toast('Não encontrei esse agendamento (pode ter sido excluído).', 'erro'); return; }

  state.agendaDataAtual = chaveParaData(a.dataChave);
  state.filtroProfissional = 'todos';
  state.filtroStatus = 'todos';
  irPara('agenda');
  abrirDetalhesAgendamento(id);
}

// Chamado quando o painel termina de carregar: atende ao ?agendamento=ID da URL e a qualquer toque
// que chegou por mensagem enquanto carregava.
function tratarLinkDeNotificacao() {
  const id = new URLSearchParams(window.location.search).get('agendamento');
  if (id) {
    window.history.replaceState(null, '', window.location.pathname);   // limpa o ?agendamento= da barra
    abrirAgendamentoDaNotificacao(id);
  }
  const pendente = state.notificacaoPendenteId;
  state.notificacaoPendenteId = null;
  if (pendente) abrirAgendamentoDaNotificacao(pendente);
}

if ('serviceWorker' in navigator) {
  navigator.serviceWorker.addEventListener('message', (e) => {
    const m = e.data;
    if (m && m.messageType === 'notification-clicked' && m.data && m.data.agendamentoId) {
      abrirAgendamentoDaNotificacao(m.data.agendamentoId);
    }
  });
}

// Pede ao navegador pra buscar a versão mais nova do service worker de notificações.
function atualizarServiceWorker() {
  if (!('serviceWorker' in navigator)) return;
  navigator.serviceWorker.getRegistration('/firebase-messaging-sw.js')
    .then((r) => r && r.update())
    .catch(() => {});
}

// Escuta notificações chegando ENQUANTO o painel está aberto e em primeiro plano.
// Sem isso, o navegador recebe a notificação silenciosamente e não mostra nada na tela
// quando a aba do admin já está ativa (só mostra automaticamente em segundo plano).
let listenerForegroundAtivo = false;
async function ouvirNotificacoesEmPrimeiroPlano() {
  if (listenerForegroundAtivo) return;
  if (!('Notification' in window) || Notification.permission !== 'granted') return;

  try {
    const { getMessaging, onMessage } = await carregarMessaging();
    if (listenerForegroundAtivo) return;
    const messaging = getMessaging(getApp());
    onMessage(messaging, (payload) => {
      const corpo = (payload.notification && payload.notification.body) || '';
      // Em primeiro plano, mostra só o toast — a notificação nativa do sistema
      // já é tratada automaticamente em segundo plano, evitando duplicidade
      toast(`🔔 ${corpo}`, 'sucesso');
    });
    listenerForegroundAtivo = true;
  } catch (err) {
    console.error('Erro ao escutar notificações em primeiro plano:', err);
  }
}

// Confirmação com a janela do próprio painel (a do navegador deixava o botão "Sair" marcado depois de cancelar)
function handleLogout() {
  const botao = $('#btn-logout');
  if (botao) botao.blur();
  abrirModal('Sair do painel', '<p style="color:var(--text-dim);line-height:1.5;margin:0;">Deseja realmente sair? Você vai precisar entrar de novo com e-mail e senha.</p>', `<button class="btn-acao-secundario" id="modal-cancel">Cancelar</button><button class="btn-acao-perigo" id="modal-confirmar-sair">Sair</button>`);
  $('#modal-cancel').addEventListener('click', fecharModal);
  $('#modal-confirmar-sair').addEventListener('click', async () => {
    fecharModal();
    await signOut(auth);
  });
}

function mostrarLogin(msg) {
  // Restaura identidade visual padrão da 77 IS (corrige cor "presa" do último negócio logado)
  resetarTema();

  $('#loading').classList.add('hidden');
  $('#admin-app').classList.add('hidden');
  $('#tela-login').classList.remove('hidden');

  // Reset do botão de login (corrige bug do botão travado em "Entrando..." após logout)
  const btn = $('#btn-login');
  btn.disabled = false;
  btn.textContent = 'Entrar';

  if (msg) {
    $('#erro-login').textContent = msg;
    $('#erro-login').classList.remove('hidden');
  } else {
    $('#erro-login').classList.add('hidden');
  }
}

function mostrarApp() {
  state.appPronto = true;
  $('#loading').classList.add('hidden');
  $('#tela-login').classList.add('hidden');
  $('#admin-app').classList.remove('hidden');
}

function renderizarUserInfo(userData) {
  $('#user-nome').textContent = userData.nome || state.user.email;
  $('#user-email').textContent = state.user.email;
  $('#user-avatar').textContent = iniciais(userData.nome || state.user.email);
}

// ========================================
// CARREGAR DADOS DA BARBEARIA
// ========================================

// ========================================
// SITUAÇÃO DA CONTA (trial / suspensão)
// ========================================
// O link público funciona desde o cadastro (trial de 30 dias já em andamento).
// Aqui o dono só é avisado quando o trial está acabando/acabou ou a conta foi
// suspensa — a regra de quando o link público para de aceitar agendamentos
// vive no servidor (api/_lib/negocio.js).
function avisarSituacaoConta() {
  let el = document.getElementById('aviso-situacao');
  if (!el) {
    el = document.createElement('div');
    el.id = 'aviso-situacao';
    el.setAttribute('role', 'status');
    el.style.cssText = 'position:sticky;top:0;z-index:50;padding:10px 16px;font-size:14px;text-align:center;border-bottom:1px solid var(--border);';
    document.body.prepend(el);
  }

  const status = state.barbearia.status || 'trial';
  let texto = '';
  let cor = '';

  if (status === 'suspensa') {
    texto = '⛔ Sua conta está suspensa: o link público não aceita novos agendamentos. Fale com o suporte da 77 IS para reativar.';
    cor = 'background:#3a1414;color:#ffb4b4;';
  } else if (status === 'trial' && state.barbearia.trialFim) {
    const dias = Math.ceil((Date.parse(state.barbearia.trialFim) - Date.now()) / 86400000);
    if (dias <= 7 && dias >= 0) {
      texto = `🎁 Seu teste grátis termina em ${dias} dia${dias === 1 ? '' : 's'}. Fale com a 77 IS para continuar usando sem interrupção.`;
      cor = 'background:#0e2238;color:#00D2FF;';
    } else if (dias < 0) {
      texto = '⚠️ Seu teste grátis terminou. Fale com a 77 IS para ativar o plano — em poucos dias o link público deixa de aceitar agendamentos.';
      cor = 'background:#3a2410;color:#ffc58a;';
    }
  }

  el.textContent = texto;
  el.style.cssText = el.style.cssText.replace(/background:[^;]*;|color:[^;]*;/g, '') + cor;
  el.style.display = texto ? 'block' : 'none';
}

// ========================================
// LISTENERS EM TEMPO REAL
// ========================================
// Devolve uma promessa que se cumpre quando as CINCO fontes (negócio, serviços, profissionais, agendamentos
// e clientes) entregaram o 1º retrato — é a partir daí que a tela pode aparecer.
function ativarListenersTempoReal() {
  desativarListeners();
  const negocioRef = doc(db, 'barbearias', state.barbeariaId);
  state.negocioExiste = false;
  state.barbearia = null;

  // Quem não vê tudo só pode ler o PRÓPRIO profissional e os agendamentos dele (as regras do Firestore recusam o resto):
  // a consulta tem de filtrar, e a lista de clientes sai desses agendamentos.
  const restrito = !state.papel.verTodos;
  const meuProf = state.papel.profissionalId;
  // CONSUMO DO FIRESTORE (plano gratuito: 50 mil leituras/dia): cada documento de uma escuta custa 1 leitura A CADA
  // abertura do painel. Por isso o painel só escuta os agendamentos dos últimos JANELA_DIAS_PASSADOS dias + todos os
  // futuros; a lista de clientes e o histórico antigo só são baixados quando a pessoa pede (Clientes, Relatórios, outro dia).
  state.janelaDesde = chaveDiasAtras(JANELA_DIAS_PASSADOS);
  state.historico = {};                 // agendamentos antigos já baixados sob demanda
  state.historicoDesde = state.janelaDesde;
  state.diasCarregados = new Set();
  state.agendamentosJanela = {};
  state.clientes = {};
  state.clientesCarregados = false;
  state.carregandoClientes = false;
  filaHistorico = Promise.resolve();
  const fontes = new Set(['negocio', 'servicos', 'profissionais', 'agendamentos', 'clientes']);
  const chegaram = new Set();
  let cumprir, falhar;
  const prontos = new Promise((ok, erro) => { cumprir = ok; falhar = erro; });
  // Sem resposta em 20 s: em vez de ficar "Entrando..." para sempre, falha dizendo QUAL leitura não respondeu
  const relogio = setTimeout(() => {
    if (chegaram.size < fontes.size) {
      const faltam = [...fontes].filter((f) => !chegaram.has(f)).join(', ');
      console.error('Tempo esgotado esperando o Firestore. Sem resposta de: ' + faltam);
      const e = new Error('Sem resposta de: ' + faltam); e.code = 'tempo-esgotado'; e.faltam = faltam; falhar(e);
    }
  }, 20000);
  prontos.then(() => clearTimeout(relogio), () => clearTimeout(relogio));
  const marcar = (nome) => { chegaram.add(nome); if (chegaram.size === fontes.size) cumprir(); };
  const comErro = (nome) => (err) => {
    console.error('Erro ao acompanhar ' + nome + ':', err);
    if (chegaram.size < fontes.size) falhar(err);       // falha na abertura: o chamador mostra a mensagem
  };
  const redesenhar = () => { if (state.appPronto) renderizarViewAtual(); };   // antes da tela aparecer não há o que desenhar

  state.listeners.push(onSnapshot(negocioRef, (snap) => {
    state.negocioExiste = snap.exists();
    state.barbearia = snap.data() || {};
    if (state.appPronto) {
      $('#sidebar-barbearia').textContent = state.barbearia.nome || '—';
      avisarSituacaoConta();
    }
    redesenhar();
    marcar('negocio');
  }, comErro('negocio')));

  const origem = {
    servicos: () => collection(negocioRef, 'servicos'),
    profissionais: () => (restrito ? doc(negocioRef, 'profissionais', meuProf) : collection(negocioRef, 'profissionais')),
    agendamentos: () => (restrito
      ? query(collection(negocioRef, 'agendamentos'), where('profissionalId', '==', meuProf), where('dataChave', '>=', state.janelaDesde))
      : query(collection(negocioRef, 'agendamentos'), where('donoVe', '==', true), where('dataChave', '>=', state.janelaDesde)))   // PRIVACIDADE DO SÓCIO: o dono só lê donoVe == true
  };
  marcar('clientes');                                     // clientes: sob demanda (carregarClientes), não na abertura
  if (restrito) {
    if (!meuProf) {                                       // sem profissional vinculado não há nada deles para ver
      state.profissionais = {}; state.agendamentos = {};
      marcar('profissionais'); marcar('agendamentos');
    }
  }
  ['servicos', 'profissionais', 'agendamentos', 'clientes'].forEach((chave) => {
    if (chave === 'clientes' || (restrito && !meuProf && (chave === 'profissionais' || chave === 'agendamentos'))) return;
    state.listeners.push(onSnapshot(origem[chave](), (snap) => {
      const dados = {};
      if (chave === 'profissionais' && restrito) { if (snap.exists()) dados[snap.id] = snap.data(); }
      else snap.forEach(d => { dados[d.id] = d.data(); });
      if (chave === 'agendamentos') {
        Object.values(dados).forEach((a) => {
          if (a.status === 'aguardando_sinal' && a.sinalExpiraEm && Date.parse(a.sinalExpiraEm) <= Date.now()) { a.status = 'cancelado'; a._sinalExpirado = true; }
        });
      }
      if (chave === 'agendamentos') {
        state.agendamentosJanela = dados;
        state.agendamentos = { ...state.historico, ...dados };       // + o que já foi baixado sob demanda
        if (restrito) state.clientes = clientesDosAgendamentos(state.agendamentos);
      } else state[chave] = dados;
      redesenhar();
      marcar(chave);
    }, comErro(chave)));
  });
  return prontos;
}

// ---- Dados sob demanda (poupam leituras do Firestore; ver comentário em ativarListenersTempoReal) ----
const JANELA_DIAS_PASSADOS = 7;
function chaveDiasAtras(n) { const d = new Date(); d.setDate(d.getDate() - n); return dataParaChave(d); }

// Uma consulta que não responde não pode travar a aba (nem as próximas, que esperam na fila): falha depois de 20 s.
function comLimite(promessa, ms = 20000) {
  let relogio;
  return Promise.race([promessa, new Promise((_, falhar) => { relogio = setTimeout(() => falhar(new Error('O banco não respondeu em ' + ms / 1000 + ' s')), ms); })]).finally(() => clearTimeout(relogio));
}
// Tempo de carregamento das abas sob demanda (para diagnosticar lentidão): localStorage.ap_diag_abas, últimas 12
function anotarAba(aba, ms) {
  try {
    const lista = JSON.parse(localStorage.getItem('ap_diag_abas') || '[]');
    lista.push({ em: new Date().toISOString(), aba, ms });
    localStorage.setItem('ap_diag_abas', JSON.stringify(lista.slice(-12)));
  } catch (_) { /* sem armazenamento: ok */ }
}
let filaHistorico = Promise.resolve();
const emSerie = (fn) => { filaHistorico = filaHistorico.then(fn, fn); return filaHistorico; };
function juntarAgendamentos() {
  state.agendamentos = { ...state.historico, ...state.agendamentosJanela };
  if (!state.papel.verTodos) state.clientes = clientesDosAgendamentos(state.agendamentos);
}
function consultaAgendamentos(...filtros) {
  const base = [collection(db, 'barbearias', state.barbeariaId, 'agendamentos')];
  const meu = !state.papel.verTodos ? [where('profissionalId', '==', state.papel.profissionalId)] : [where('donoVe', '==', true)];   // dono: sem a agenda de sócio
  return query(base[0], ...meu, ...filtros);
}

/** Baixa (uma vez) os agendamentos de [deChave, janela). Usado por Relatórios e Clientes. */
function garantirHistorico(deChave) {
  return emSerie(async () => {
    if (!deChave || deChave >= state.historicoDesde) return;
    if (!state.papel.verTodos && !state.papel.profissionalId) return;
    const snap = await comLimite(getDocs(consultaAgendamentos(where('dataChave', '>=', deChave), where('dataChave', '<', state.historicoDesde))));
    snap.forEach((d) => { state.historico[d.id] = d.data(); });
    state.historicoDesde = deChave;
    juntarAgendamentos();
  });
}

/** Baixa só UM dia antigo (agenda navegando para trás). */
function garantirDia(chave) {
  return emSerie(async () => {
    if (!chave || chave >= state.historicoDesde || state.diasCarregados.has(chave)) return;
    if (!state.papel.verTodos && !state.papel.profissionalId) return;
    const snap = await comLimite(getDocs(consultaAgendamentos(where('dataChave', '==', chave))));
    snap.forEach((d) => { state.historico[d.id] = d.data(); });
    state.diasCarregados.add(chave);
    juntarAgendamentos();
  });
}

/** Lista de clientes: quem vê tudo baixa a coleção uma vez; os demais a derivam dos próprios agendamentos (histórico inteiro). */
function carregarClientes() {
  // quem vê tudo lê as fichas direto, sem esperar na fila do histórico; os demais derivam a lista do próprio histórico
  const naFila = !state.papel.verTodos ? emSerie : (fn) => fn();
  return naFila(async () => {
    if (!state.papel.verTodos) {
      if (state.papel.profissionalId && state.historicoDesde > '2000-01-01') {
        const snap = await comLimite(getDocs(consultaAgendamentos(where('dataChave', '<', state.historicoDesde))));
        snap.forEach((d) => { state.historico[d.id] = d.data(); });
        state.historicoDesde = '2000-01-01';
      }
      juntarAgendamentos();
      state.clientesCarregados = true;
      return;
    }
    if (state.clientesCarregados) return;
    const snap = await comLimite(getDocs(query(collection(db, 'barbearias', state.barbeariaId, 'clientes'), where('donoVe', '==', true))));   // fichas do lado do dono (as de sócio são dele)
    const todos = {};
    snap.forEach((d) => { todos[d.id] = d.data(); });
    state.clientes = { ...todos, ...state.clientes };
    state.clientesCarregados = true;
  });
}

function desativarListeners() {
  state.listeners.forEach(unsub => unsub());
  state.listeners = [];
}

// ========================================
// NAVEGAÇÃO ENTRE VIEWS
// ========================================
function inicializarNavegacao() {
  $$('.nav-item').forEach(item => {
    item.addEventListener('click', () => {
      irPara(item.dataset.view);
    });
  });
}

// O que cada papel enxerga. Quem não gere o negócio não vê Serviços/Configurações/Equipe; quem não vê tudo
// só tem a própria agenda, os próprios clientes e o próprio perfil (as regras do Firestore garantem o resto).
function souDono() { return state.papel.verTodos && state.papel.gerirNegocio; }
const ROTULO_PERFIL = { dono: 'Profissionais', socio: 'Minhas configurações', funcionario: 'Meu perfil' };

function viewPermitida(view) {
  const papel = state.papel.papel;
  if (view === 'configuracoes' || view === 'equipe' || view === 'clube') return souDono();     // o clube de assinatura é do dono
  if (view === 'servicos') return souDono() || papel === 'socio';     // sócio vê o catálogo e cuida dos serviços que são só dele
  return true;
}

let cartaoPushOrigem = null;   // onde o cartão de notificações mora em Configurações (para devolvê-lo ao trocar de conta)
// Profissionais que o usuário pode escolher/ver como "lado dele": o dono não vê os de sócio (agenda e clientes deles são dos sócios)
function profissionaisDoMeuLado() {
  return Object.entries(state.profissionais).filter(([, p]) => !(souDono() && p.socio === true));
}
const ocultarSeNao = (sel, mostrar) => { const el = document.querySelector(sel); if (el) el.style.display = mostrar ? '' : 'none'; };
function aplicarPermissoesNaTela() {
  const p = state.papel;
  $$('.nav-item').forEach((n) => { n.style.display = viewPermitida(n.dataset.view) ? '' : 'none'; });
  const admin = p.verTodos && p.gerirNegocio;
  // Aba Equipe: só aparece depois que o dono diz que tem equipe (ou na Configurações, onde ele pode ligar quando quiser)
  const navEquipe = document.querySelector('.nav-item[data-view="equipe"]');
  if (navEquipe) navEquipe.style.display = admin && state.equipeAtiva === true ? '' : 'none';
  ocultarSeNao('#btn-novo-servico', admin || p.papel === 'socio');
  const ocultar = (sel, esconder) => { const el = $(sel); if (el) el.style.display = esconder ? 'none' : ''; };
  ocultar('#filtro-profissional', !p.verTodos);
  ocultar('#btn-novo-profissional', !admin);
  // Notificações: todos recebem o que é do seu profissional. Quem não vê Configurações (onde fica o cartão) o encontra em Meu perfil.
  const cartaoPush = $('#card-notificacoes-push');
  const viewPerfil = $('#view-profissionais');
  if (cartaoPush && !cartaoPushOrigem) cartaoPushOrigem = { pai: cartaoPush.parentNode, proximo: cartaoPush.nextSibling };
  if (cartaoPush && viewPerfil && !p.gerirNegocio) { cartaoPush.style.marginTop = '20px'; viewPerfil.appendChild(cartaoPush); }
  else if (cartaoPush && cartaoPushOrigem && cartaoPush.parentNode !== cartaoPushOrigem.pai) cartaoPushOrigem.pai.insertBefore(cartaoPush, cartaoPushOrigem.proximo);   // troca de conta sem recarregar: volta para Configurações
  const rotulo = document.querySelector('.nav-item[data-view="profissionais"] .nav-label');
  const nomeTela = ROTULO_PERFIL[p.papel] || 'Meu perfil';
  if (rotulo) rotulo.textContent = nomeTela;
  const tituloPerfil = document.querySelector('#view-profissionais .view-titulo'), subPerfil = document.querySelector('#view-profissionais .view-sub');
  if (tituloPerfil) tituloPerfil.textContent = nomeTela;
  if (subPerfil) subPerfil.textContent = admin ? 'Gerencie a equipe e horários de trabalho'
    : (p.papel === 'socio' ? 'Seus dados, horário, preços, Pix e se você cobra sinal — só você vê e altera' : 'Seus dados e horário de trabalho (o dono configura tudo por aqui)');
}

function irPara(view) {
  if (!viewPermitida(view)) view = 'dashboard';
  state.viewAtual = view;
  $$('.nav-item').forEach(n => n.classList.toggle('ativo', n.dataset.view === view));
  $$('.view').forEach(v => v.classList.toggle('ativa', v.id === `view-${view}`));
  renderizarViewAtual();
}

function renderizarViewAtual() {
  renderizarPendencias();
  switch (state.viewAtual) {
    case 'dashboard': renderizarDashboard(); break;
    case 'agenda': renderizarAgenda(); break;
    case 'servicos': renderizarServicos(); break;
    case 'profissionais': renderizarProfissionais(); if (!state.papel.gerirNegocio && !state.statusPushCarregado) { state.statusPushCarregado = true; carregarStatusNotificacoes(); } break;
    case 'relatorios': renderizarRelatorios(); break;
    case 'clientes': renderizarClientes(); break;
    case 'configuracoes': renderizarConfiguracoes(); renderizarCartaoEquipeConfig(); break;
    case 'equipe': renderizarEquipe(); break;
    case 'clube': renderizarClube(); break;
  }
}

// Os botões e atalhos são ligados UMA vez só. Antes, cada saída e nova entrada no painel (sem recarregar a página) ligava
// tudo de novo: depois de algumas entradas cada clique rodava várias vezes (telas redesenhadas em dobro, salvar/confirmar repetidos).
let eventosLigados = false;
async function renderizarTudo() {
  if (!eventosLigados) {
    inicializarNavegacao();
    inicializarEventosViews();
    eventosLigados = true;
  }
  renderizarViewAtual();
}

// ========================================
// VIEW: DASHBOARD
// ========================================
function renderizarDashboard() {
  const hoje = new Date();
  $('#dashboard-data').textContent = formatarDataLonga(hoje);

  const hojeChave = dataParaChave(hoje);
  const agsHoje = Object.entries(state.agendamentos)
    .map(([id, a]) => ({ ...a, id }))
    .filter(a => a.dataChave === hojeChave);

  const concluidos = agsHoje.filter(a => a.status === 'concluido');
  const confirmados = agsHoje.filter(a => a.status === 'confirmado');
  const cancelados = agsHoje.filter(a => a.status === 'cancelado');

  // Faturamento
  const faturamento = concluidos.reduce((s, a) => s + (a.valorTotal || 0), 0);
  $('#kpi-faturamento').textContent = formatarMoeda(faturamento);
  $('#kpi-faturamento-extra').textContent = `${concluidos.length} atendimento${concluidos.length !== 1 ? 's' : ''} concluído${concluidos.length !== 1 ? 's' : ''}`;

  // Agendamentos
  $('#kpi-agendamentos').textContent = agsHoje.length - cancelados.length;
  // remarcados = agendamentos que ERAM de hoje e foram movidos para outro dia/horário (pelo dono ou pelo cliente).
  // Eles não estão mais em agsHoje (a data mudou), então vêm da data de origem guardada na remarcação.
  const remarcados = Object.values(state.agendamentos).filter(a => a.remarcadoDeDataChave === hojeChave && a.dataChave !== hojeChave && a.status !== 'cancelado');
  const plural = (n, s, p) => `${n} ${n === 1 ? s : p}`;
  const faltas = cancelados.filter(a => a.motivoCancelamento === 'nao-compareceu').length;
  $('#kpi-agendamentos-extra').textContent =
    `${plural(concluidos.length, 'concluído', 'concluídos')} · ${plural(confirmados.length, 'pendente', 'pendentes')} · ` +
    `${plural(cancelados.length, 'cancelado', 'cancelados')}${faltas ? ` (${plural(faltas, 'falta', 'faltas')})` : ''} · ` +
    plural(remarcados.length, 'remarcado', 'remarcados');

  // Ticket médio
  const ticket = concluidos.length > 0 ? faturamento / concluidos.length : 0;
  $('#kpi-ticket').textContent = formatarMoeda(ticket);

  // Fim previsto do expediente
  const proximos = confirmados.sort((a, b) => horaParaMinutos(a.horario) - horaParaMinutos(b.horario));
  if (proximos.length > 0) {
    const ultimo = proximos[proximos.length - 1];
    const fimMin = horaParaMinutos(ultimo.horario) + ultimo.duracaoMin;
    $('#kpi-fim').textContent = minutosParaHora(fimMin);
    const restantes = proximos.length;
    $('#kpi-fim-extra').textContent = `${restantes} agendamento${restantes !== 1 ? 's' : ''} pela frente`;
  } else {
    $('#kpi-fim').textContent = '—';
    $('#kpi-fim-extra').textContent = 'Nenhum agendamento pendente';
  }

  // Próximo cliente
  const agora = new Date();
  const minAgora = agora.getHours() * 60 + agora.getMinutes();
  const proximo = proximos.find(a => horaParaMinutos(a.horario) >= minAgora) || proximos[0];
  if (proximo) {
    $('#proximo-cliente').innerHTML = `
      <div class="proximo-avatar">${escapeHtml(iniciais(proximo.clienteNome))}</div>
      <div class="proximo-info">
        <div class="proximo-nome">${escapeHtml(proximo.clienteNome)}</div>
        <div class="proximo-detalhes">
          ${escapeHtml(proximo.profissionalNome)} • ${(proximo.servicos || []).map(s => escapeHtml(s.nome)).join(' + ')}
        </div>
        <span class="proximo-horario">⏰ ${escapeHtml(proximo.horario)}</span>
      </div>
    `;
  } else {
    $('#proximo-cliente').innerHTML = '<div class="vazio-msg">Nenhum cliente agendado a seguir</div>';
  }

  // Faturamento por serviço
  const fatPorServico = {};
  concluidos.forEach(a => {
    (a.servicos || []).forEach(s => {
      if (!fatPorServico[s.nome]) fatPorServico[s.nome] = { valor: 0, qtd: 0 };
      fatPorServico[s.nome].valor += s.preco || 0;
      fatPorServico[s.nome].qtd += 1;
    });
  });
  const fatArr = Object.entries(fatPorServico).map(([nome, d]) => [nome, d.valor, d.qtd]).sort((a, b) => b[1] - a[1]);
  if (fatArr.length === 0) {
    $('#fat-por-servico').innerHTML = '<div class="vazio-msg">Sem faturamento registrado hoje</div>';
  } else {
    const max = fatArr[0][1];
    $('#fat-por-servico').innerHTML = fatArr.map(([nome, valor, qtd]) => `
      <div class="fat-item">
        <div class="fat-info">
          <div class="fat-nome-row">
            <span class="fat-nome">${escapeHtml(nome)} <span class="fat-qtd" style="opacity:.7;font-weight:400">· ${qtd} ${qtd === 1 ? 'realizado' : 'realizados'}</span></span>
            <span class="fat-valor">${formatarMoeda(valor)}</span>
          </div>
          <div class="fat-bar-bg">
            <div class="fat-bar" style="width: ${(valor / max) * 100}%"></div>
          </div>
        </div>
      </div>
    `).join('');
  }

  // Lista hoje
  $('#hoje-count').textContent = `${agsHoje.length} agendamento${agsHoje.length !== 1 ? 's' : ''}`;

  // Botão "Enviar lembretes do dia" — Solução Híbrida 2.0
  const pendentesLembrete = confirmados.filter(a => !a.lembreteEnviado);
  renderizarBotaoLembretesEmLote(pendentesLembrete);

  if (agsHoje.length === 0) {
    $('#lista-hoje').innerHTML = '<div class="vazio-msg">Nenhum agendamento hoje</div>';
  } else {
    const sorted = agsHoje.sort((a, b) => horaParaMinutos(a.horario) - horaParaMinutos(b.horario));
    $('#lista-hoje').innerHTML = sorted.map(a => renderizarCardAgendamento(a)).join('');
    $$('#lista-hoje .agendamento-card').forEach(c => {
      c.addEventListener('click', () => abrirDetalhesAgendamento(c.dataset.id));
    });
  }
}

function renderizarBotaoLembretesEmLote(pendentes) {
  // Remove botão antigo se existir
  const antigo = document.getElementById('btn-lembretes-lote-container');
  if (antigo) antigo.remove();

  if (pendentes.length === 0) return;

  const cardHeader = document.querySelector('#view-dashboard .lista-agendamentos').previousElementSibling;
  const container = document.createElement('div');
  container.id = 'btn-lembretes-lote-container';
  container.style.cssText = 'margin: 12px 0; padding: 14px; background: rgba(0, 119, 255, 0.10); border: 1px solid rgba(0, 119, 255, 0.4); border-radius: 12px; display: flex; justify-content: space-between; align-items: center; gap: 12px; flex-wrap: wrap;';
  container.innerHTML = `
    <div style="flex:1; min-width: 200px;">
      <div style="font-family: 'Bricolage Grotesque', sans-serif; font-weight: 700; font-size: 14px; color: var(--accent); margin-bottom: 2px;">
        💬 ${pendentes.length} cliente${pendentes.length !== 1 ? 's' : ''} sem lembrete
      </div>
      <div style="font-size: 12px; color: var(--text-dim);">Envie agora pra reduzir faltas no dia</div>
    </div>
    <button id="btn-enviar-lembretes" class="btn-acao">Enviar lembretes</button>
  `;
  cardHeader.parentNode.insertBefore(container, cardHeader.nextSibling);

  document.getElementById('btn-enviar-lembretes').addEventListener('click', () => abrirModalLembretes(pendentes));
}

function abrirModalLembretes(pendentes) {
  const ordenados = [...pendentes].sort((a, b) => horaParaMinutos(a.horario) - horaParaMinutos(b.horario));

  const corpo = `
    <p style="color: var(--text-dim); font-size: 13px; margin-bottom: 16px; line-height: 1.5;">
      Clique em cada cliente pra abrir o WhatsApp com a mensagem pronta. Após enviar, marque como "lembrado" pra não duplicar.
    </p>
    <div style="display: flex; flex-direction: column; gap: 8px;">
      ${ordenados.map(a => `
        <div class="lembrete-item" data-id="${escapeHtml(a.id)}" style="background: var(--surface-2); border: 1px solid var(--border); border-radius: 10px; padding: 12px; display: flex; gap: 12px; align-items: center;">
          <div style="font-family: 'Bricolage Grotesque', sans-serif; font-weight: 700; color: var(--accent); min-width: 50px;">${escapeHtml(a.horario)}</div>
          <div style="flex: 1; min-width: 0;">
            <div style="font-weight: 600; font-size: 14px; margin-bottom: 2px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis;">${escapeHtml(a.clienteNome)}</div>
            <div style="font-size: 11px; color: var(--text-muted);">${(a.servicos || []).map(s => escapeHtml(s.nome)).join(' + ')}</div>
          </div>
          <button class="btn-mini" data-acao="lembrar" style="background: rgba(74, 222, 128, 0.1); border-color: rgba(74, 222, 128, 0.3); color: var(--success);">💬 Enviar</button>
        </div>
      `).join('')}
    </div>
  `;
  const rodape = `
    <button class="btn-acao-secundario" id="modal-cancel">Fechar</button>
  `;
  abrirModal(`Lembretes pendentes (${ordenados.length})`, corpo, rodape);

  document.getElementById('modal-cancel').addEventListener('click', fecharModal);

  // Eventos individuais — único método garantido de funcionar em qualquer navegador.
  // Abrir várias abas de uma vez via código é bloqueado pelos navegadores por segurança,
  // então o envio é feito um clique por cliente.
  document.querySelectorAll('.lembrete-item button[data-acao="lembrar"]').forEach(btn => {
    btn.addEventListener('click', async (e) => {
      const item = e.target.closest('.lembrete-item');
      const id = item.dataset.id;
      const ag = state.agendamentos[id];
      if (!ag) return;

      // Abre WhatsApp
      enviarLembreteWhatsapp(ag);

      // Marca como lembrado no banco
      await marcarLembreteEnviado(id);

      // Atualiza visual
      item.style.opacity = '0.5';
      btn.textContent = '✓ Enviado';
      btn.disabled = true;
    });
  });
}

async function marcarLembreteEnviado(agendamentoId) {
  try {
    await updateDoc(doc(db, 'barbearias', state.barbeariaId, 'agendamentos', agendamentoId), {
      lembreteEnviado: true,
      lembreteEnviadoEm: new Date().toISOString()
    });
  } catch (err) {
    console.error('Erro ao marcar lembrete:', err);
  }
}

const ROTULO_STATUS = { confirmado: 'Confirmado', concluido: 'Concluído', cancelado: 'Cancelado', aguardando_sinal: 'Aguardando sinal', sinal_informado: 'Pagamento informado' };

function renderizarCardAgendamento(a) {
  const statusClass = a.status === 'concluido' ? 'concluido' : a.status === 'cancelado' ? 'cancelado' : '';
  const statusLabel = a._sinalExpirado ? 'Sinal expirado' : ROTULO_STATUS[a.status];
  const statusCor = { confirmado: 'confirmado', concluido: 'concluido', cancelado: 'cancelado', aguardando_sinal: 'aguardando_sinal', sinal_informado: 'sinal_informado' }[a.status];
  const lembreteBadge = (a.status === 'confirmado' && a.lembreteEnviado)
    ? '<span title="Lembrete enviado" style="color: var(--success); font-size: 11px; margin-right: 4px;">💬✓</span>'
    : '';
  const remarcadoBadge = (a.remarcadoEm && a.status !== 'cancelado')
    ? `<span title="Este agendamento foi remarcado" style="color: var(--accent); font-size: 11px; margin-left: 6px;">🔁 Remarcado${a.remarcadoDeDataChave ? ' (era ' + formatarDataCurta(a.remarcadoDeDataChave) + ' às ' + escapeHtml(a.remarcadoDeHorario || '') + ')' : ''}</span>`
    : '';
  return `
    <div class="agendamento-card ${statusClass}" data-id="${escapeHtml(a.id)}">
      <div class="agendamento-hora">${escapeHtml(a.horario)}</div>
      <div class="agendamento-info">
        <div class="agendamento-cliente">${lembreteBadge}${escapeHtml(a.clienteNome)}${remarcadoBadge}</div>
        <div class="agendamento-detalhes">
          ${escapeHtml(a.profissionalNome)} • ${(a.servicos || []).map(s => escapeHtml(s.nome)).join(' + ')}
        </div>
      </div>
      <div class="agendamento-valor">${formatarMoeda(a.valorTotal)}</div>
      <span class="agendamento-status status-${statusCor}">${statusLabel}</span>
    </div>
  `;
}

// ========================================
// VIEW: AGENDA
// ========================================
function renderizarAgenda() {
  // Sincroniza input de data
  $('#agenda-data-input').value = dataParaChave(state.agendaDataAtual);

  // Dia mais antigo que a janela escutada: baixa só esse dia e redesenha
  const diaPedido = dataParaChave(state.agendaDataAtual);
  if (diaPedido < state.historicoDesde && !state.diasCarregados.has(diaPedido)) {
    $('#agenda-timeline').innerHTML = '<div class="vazio-msg">Carregando...</div>';
    garantirDia(diaPedido).then(() => { if (dataParaChave(state.agendaDataAtual) === diaPedido) renderizarAgenda(); })
      .catch((err) => { console.error('Erro ao carregar o dia:', err); $('#agenda-timeline').innerHTML = '<div class="vazio-msg">Não foi possível carregar este dia. Tente de novo.</div>'; });
    return;
  }

  // Atualiza filtro de profissionais
  const filtroProf = $('#filtro-profissional');
  const valorAtual = filtroProf.value;
  filtroProf.innerHTML = '<option value="todos">Todos profissionais</option>' +
    profissionaisDoMeuLado()
      .filter(([id, p]) => p.ativo !== false)
      .map(([id, p]) => `<option value="${id}">${escapeHtml(p.nome)}</option>`).join('');
  filtroProf.value = state.filtroProfissional || 'todos';

  // Filtra agendamentos da data
  const chave = dataParaChave(state.agendaDataAtual);
  let ags = Object.entries(state.agendamentos)
    .map(([id, a]) => ({ ...a, id }))
    .filter(a => a.dataChave === chave);

  if (state.filtroProfissional !== 'todos') {
    ags = ags.filter(a => a.profissionalId === state.filtroProfissional);
  }
  if (state.filtroStatus !== 'todos') {
    ags = ags.filter(a => a.status === state.filtroStatus);
  }

  ags.sort((a, b) => horaParaMinutos(a.horario) - horaParaMinutos(b.horario));

  if (ags.length === 0) {
    $('#agenda-timeline').innerHTML = '<div class="vazio-msg">Nenhum agendamento nessa data</div>';
  } else {
    $('#agenda-timeline').innerHTML = ags.map(a => renderizarCardAgendamento(a)).join('');
    $$('#agenda-timeline .agendamento-card').forEach(c => {
      c.addEventListener('click', () => abrirDetalhesAgendamento(c.dataset.id));
    });
  }
}

// ========================================
// DETALHES DO AGENDAMENTO (MODAL)
// ========================================
function abrirDetalhesAgendamento(id) {
  const a = state.agendamentos[id];
  if (!a) return;

  const fimMin = horaParaMinutos(a.horario) + a.duracaoMin;
  const data = chaveParaData(a.dataChave);
  const dataStr = formatarDataLonga(data);
  const lembreteStr = a.lembreteEnviado
    ? '<span style="color: var(--success);">✓ Lembrete enviado</span>'
    : '<span style="color: var(--warning);">Não enviado</span>';

  const corpo = `
    <div class="det-resumo">
      <div class="det-linha"><span class="label">Cliente</span><span class="valor">${escapeHtml(a.clienteNome)}</span></div>
      <div class="det-linha"><span class="label">WhatsApp</span><span class="valor">${escapeHtml(formatarWhatsapp(a.clienteWhatsapp))}</span></div>
      <div class="det-linha"><span class="label">Profissional</span><span class="valor">${escapeHtml(a.profissionalNome)}</span></div>
      <div class="det-linha"><span class="label">Data</span><span class="valor">${dataStr}</span></div>
      <div class="det-linha"><span class="label">Horário</span><span class="valor">${escapeHtml(a.horario)} — ${minutosParaHora(fimMin)}</span></div>
      <div class="det-linha"><span class="label">Serviços</span><span class="valor">${(a.servicos || []).map(s => escapeHtml(s.nome)).join(' + ')}</span></div>
      <div class="det-linha"><span class="label">Total</span><span class="valor" style="color:var(--accent);font-family:'Bricolage Grotesque';font-weight:700;font-size:16px;">${formatarMoeda(a.valorTotal)}</span></div>
      <div class="det-linha"><span class="label">Status</span><span class="valor"><span class="agendamento-status status-${escapeHtml(a.status)}">${escapeHtml(a._sinalExpirado ? 'Sinal expirado' : (ROTULO_STATUS[a.status] || a.status))}</span></span></div>
      ${a.sinalValor ? `<div class="det-linha"><span class="label">Sinal</span><span class="valor">${formatarMoeda(a.sinalValor)} (${a.sinalPercentual || ''}%)${a.status === 'sinal_informado' && a.sinalInformadoEm ? ' — informado às ' + new Date(a.sinalInformadoEm).toLocaleTimeString('pt-BR', { hour: '2-digit', minute: '2-digit' }) : ''}${a.status === 'aguardando_sinal' && a.sinalExpiraEm ? ' — pagar até ' + new Date(a.sinalExpiraEm).toLocaleString('pt-BR', { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' }) : ''}</span></div>` : ''}
      ${a.recorrenciaId ? `<div class="det-linha"><span class="label">Horário fixo</span><span class="valor">🔁 ${NOMES_DIA_FIXO[data.getDay()]} às ${escapeHtml(a.horario)}</span></div>` : ''}
      ${a.status === 'confirmado' ? `<div class="det-linha"><span class="label">Lembrete</span><span class="valor">${lembreteStr}</span></div>` : ''}
    </div>
    <div class="det-acoes">
      ${a.status === 'sinal_informado' ? `<button class="btn-concluir" id="acao-confirmar-sinal">✓ Confirmar pagamento do sinal</button><button class="btn-cancelar" id="acao-recusar-sinal">✕ Recusar (não recebi)</button>` : ''}
      ${a.status === 'confirmado' ? `<button class="btn-concluir" id="acao-concluir">✓ Marcar como concluído</button>` : ''}
      ${a.status === 'confirmado' ? `<button class="btn-remarcar" id="acao-remarcar">🔁 Remarcar</button>` : ''}
      ${a.status === 'confirmado' ? `<button class="btn-whatsapp" id="acao-whatsapp">💬 ${a.lembreteEnviado ? 'Reenviar' : 'Enviar'} lembrete no WhatsApp</button>` : ''}
      ${a.status !== 'cancelado' && a.status !== 'concluido' ? `<button class="btn-cancelar" id="acao-cancelar">✕ Cancelar agendamento</button>` : ''}
      ${a.recorrenciaId && a.status === 'confirmado' ? `<button class="btn-cancelar" id="acao-encerrar-fixo">🔁 Encerrar horário fixo a partir desta data</button>` : ''}
    </div>
  `;

  abrirModal('Detalhes do agendamento', corpo);

  if (a.status === 'sinal_informado') {
    $('#acao-confirmar-sinal').addEventListener('click', () => confirmarSinal(id));
    $('#acao-recusar-sinal').addEventListener('click', () => recusarSinal(id));
  }

  if (a.status === 'confirmado') {
    $('#acao-concluir').addEventListener('click', () => concluirAgendamento(id));
    $('#acao-remarcar').addEventListener('click', () => modalRemarcarAgendamento(id));
    $('#acao-whatsapp').addEventListener('click', () => enviarLembreteWhatsapp({ ...a, id }));
    $('#acao-cancelar').addEventListener('click', () => cancelarAgendamento(id));
    const btnFixo = $('#acao-encerrar-fixo');
    if (btnFixo) btnFixo.addEventListener('click', async () => {
      if (!confirm('Encerrar o horário fixo de ' + a.clienteNome + ' a partir de ' + formatarDataCurta(a.dataChave) + '? Este e os próximos agendamentos da série serão cancelados.')) return;
      btnFixo.disabled = true;
      try {
        const r = await chamarRecorrencia('encerrar', { serieId: a.recorrenciaId, aPartirDe: a.dataChave });
        toast('Horário fixo encerrado. ' + r.canceladas + ' agendamento' + (r.canceladas !== 1 ? 's' : '') + ' cancelado' + (r.canceladas !== 1 ? 's' : '') + '.', 'sucesso');
        fecharModal();
      } catch (err) { toast(err.message, 'erro'); btnFixo.disabled = false; }
    });
  }
}

function modalRemarcarAgendamento(id) {
  const a = state.agendamentos[id];
  if (!a) return;

  const hojeStr = dataParaChave(new Date());
  const corpo = `
    <div class="det-resumo" style="margin-bottom:20px;">
      <div class="det-linha"><span class="label">Cliente</span><span class="valor">${escapeHtml(a.clienteNome)}</span></div>
      <div class="det-linha"><span class="label">Profissional</span><span class="valor">${escapeHtml(a.profissionalNome)}</span></div>
      <div class="det-linha"><span class="label">Serviços</span><span class="valor">${(a.servicos || []).map(s => escapeHtml(s.nome)).join(' + ')}</span></div>
      <div class="det-linha"><span class="label">Atual</span><span class="valor">${formatarDataLonga(chaveParaData(a.dataChave))} — ${escapeHtml(a.horario)}</span></div>
    </div>
    <p class="det-ajuda" style="margin:0 0 12px;font-size:13px;opacity:.75">Escolha o novo dia e o horário. O cliente continua com o mesmo profissional e os mesmos serviços.</p>
    <div class="form-grid">
      <div class="input-grupo">
        <label class="input-label">NOVA DATA</label>
        <input type="date" id="rmc-data" class="input" min="${hojeStr}" value="${escapeHtml(a.dataChave)}">
      </div>
      <div class="input-grupo">
        <label class="input-label">NOVO HORÁRIO</label>
        <select id="rmc-horario" class="input" disabled>
          <option value="">Escolha a data</option>
        </select>
      </div>
    </div>
  `;
  const rodape = `
    <button class="btn-acao-secundario" id="modal-cancel">Cancelar</button>
    <button class="btn-acao" id="modal-salvar">Confirmar nova data</button>
  `;
  abrirModal('Remarcar agendamento', corpo, rodape);

  $('#modal-cancel').addEventListener('click', fecharModal);

  function atualizarHorariosRemarcar() {
    const selectHorario = $('#rmc-horario');
    const dataStr = $('#rmc-data').value;
    if (!dataStr) {
      selectHorario.innerHTML = '<option value="">Escolha a data</option>';
      selectHorario.disabled = true;
      return;
    }
    const slots = calcularHorariosDisponiveisAdmin(a.profissionalId, chaveParaData(dataStr), a.duracaoMin, id);
    if (slots.length === 0) {
      selectHorario.innerHTML = '<option value="">Nenhum horário disponível nessa data</option>';
      selectHorario.disabled = true;
      return;
    }
    selectHorario.innerHTML = '<option value="">Selecione...</option>' + slots.map(h =>
      `<option value="${h}">${h}${h === a.horario && dataStr === a.dataChave ? ' (horário atual)' : ''}</option>`
    ).join('');
    selectHorario.disabled = false;
  }
  $('#rmc-data').addEventListener('change', atualizarHorariosRemarcar);
  atualizarHorariosRemarcar();

  $('#modal-salvar').addEventListener('click', async () => {
    const novaData = $('#rmc-data').value;
    const novoHorario = $('#rmc-horario').value;
    if (!novaData || !novoHorario) { toast('Selecione a nova data e o novo horário', 'erro'); return; }
    if (novaData === a.dataChave && novoHorario === a.horario) { toast('Escolha um dia ou horário diferente do atual', 'erro'); return; }

    const btn = $('#modal-salvar');
    btn.disabled = true;
    btn.textContent = 'Remarcando...';

    try {
      const slotsAtuais = calcularHorariosDisponiveisAdmin(a.profissionalId, chaveParaData(novaData), a.duracaoMin, id);
      if (!slotsAtuais.includes(novoHorario)) {
        toast('Esse horário acabou de ficar indisponível. Escolha outro.', 'erro');
        atualizarHorariosRemarcar();
        btn.disabled = false;
        btn.textContent = 'Confirmar nova data';
        return;
      }

      await updateDoc(doc(db, 'barbearias', state.barbeariaId, 'agendamentos', id), {
        dataChave: novaData,
        horario: novoHorario,
        lembreteEnviado: false,
        lembreteAppEm: calcularLembreteAppEm(novaData, novoHorario, minutosLembrete(state.barbearia)) || deleteField(),
        remarcadoEm: new Date().toISOString(),
        remarcadoPor: 'dono',
        remarcadoDeDataChave: a.dataChave,
        remarcadoDeHorario: a.horario
      });
      avisarCliente(id, 'remarcado');
      toast('Agendamento remarcado', 'sucesso');
      fecharModal();
    } catch (err) {
      console.error('Erro ao remarcar:', err);
      toast('Erro ao remarcar', 'erro');
      btn.disabled = false;
      btn.textContent = 'Confirmar nova data';
    }
  });
}

// ========================================
// VIEW: RELATÓRIOS (análise por período)
// ========================================
function renderizarRelatorios() {
  const pre = $('#rel-preset'), de = $('#rel-de'), ate = $('#rel-ate');
  if (!pre.dataset.ligado) {
    pre.dataset.ligado = '1';
    const p = periodoPronto('mes');
    de.value = p.de; ate.value = p.ate;
    pre.addEventListener('change', () => {
      if (pre.value !== 'custom') { const x = periodoPronto(pre.value); de.value = x.de; ate.value = x.ate; }
      renderizarRelatorios();
    });
    [de, ate].forEach(i => i.addEventListener('change', () => { pre.value = 'custom'; renderizarRelatorios(); }));
  }
  if (!de.value || !ate.value || de.value > ate.value) return;
  if (de.value < state.historicoDesde) {            // período começa antes do que está carregado: baixa o que falta e redesenha
    $('#rel-sub').textContent = 'Carregando o período...';
    ['#rel-faturamento', '#rel-atendimentos', '#rel-clientes', '#rel-cancelados'].forEach((s) => { $(s).textContent = '…'; });
    ['#rel-ticket', '#rel-faltas'].forEach((s) => { $(s).textContent = ''; });
    ['#rel-servicos', '#rel-profissionais'].forEach((s) => { $(s).innerHTML = '<div class="vazio-msg">Carregando...</div>'; });
    const pedido = de.value;
    const inicio = Date.now();
    garantirHistorico(pedido).then(() => { anotarAba('relatorios', Date.now() - inicio); if (de.value === pedido) renderizarRelatorios(); })
      .catch((err) => { console.error('Erro ao carregar o período:', err); $('#rel-sub').textContent = 'Não foi possível carregar o período. Tente de novo.'; });
    return;
  }
  const r = resumoPeriodo(state.agendamentos, de.value, ate.value);
  const plural = (n, s, p) => `${n} ${n === 1 ? s : p}`;
  $('#rel-sub').textContent = `${formatarDataCurta(de.value)}/${de.value.slice(0, 4)} a ${formatarDataCurta(ate.value)}/${ate.value.slice(0, 4)}`;
  $('#rel-faturamento').textContent = formatarMoeda(r.faturamento);
  $('#rel-ticket').textContent = `ticket médio ${formatarMoeda(r.ticket)}`;
  $('#rel-atendimentos').textContent = r.atendimentos;
  $('#rel-clientes').textContent = r.clientes;
  $('#rel-cancelados').textContent = r.cancelados;
  $('#rel-faltas').textContent = plural(r.faltas, 'não compareceu', 'não compareceram');
  const aviso = $('#rel-aviso');
  aviso.hidden = !r.pendentes;
  aviso.innerHTML = r.pendentes ? `<div class="pendencias-titulo">⚠️ ${plural(r.pendentes, 'agendamento ainda confirmado', 'agendamentos ainda confirmados')} neste período</div><div class="pendencias-sub">Não entram nos números acima até serem concluídos. Os que já passaram aparecem no Dashboard para resolver.</div>` : '';
  const barras = (lista, vazio, legenda) => {
    if (!lista.length) return `<div class="vazio-msg">${vazio}</div>`;
    const max = Math.max(...lista.map(x => x.valor), 1);
    return lista.map(x => `
      <div class="fat-item"><div class="fat-info">
        <div class="fat-nome-row">
          <span class="fat-nome">${escapeHtml(x.nome)} <span class="fat-qtd" style="opacity:.7;font-weight:400">· ${x.qtd} ${legenda(x.qtd)}</span></span>
          <span class="fat-valor">${formatarMoeda(x.valor)}</span>
        </div>
        <div class="fat-bar-bg"><div class="fat-bar" style="width: ${(x.valor / max) * 100}%"></div></div>
      </div></div>`).join('');
  };
  $('#rel-servicos').innerHTML = barras(r.servicos, 'Nenhum serviço concluído no período', n => n === 1 ? 'realizado' : 'realizados');
  $('#rel-profissionais').innerHTML = barras(r.profissionais, 'Nenhum atendimento concluído no período', n => n === 1 ? 'atendimento' : 'atendimentos');
}

// Aviso de atendimentos esquecidos (confirmados cujo horário de término + 30 min já passou)
const MARGEM_PENDENCIA_MIN = 30;
function renderizarPagamentos() {
  const box = $('#pagamentos-confirmar');
  if (!box) return 0;
  const lista = Object.entries(state.agendamentos).map(([id, a]) => ({ ...a, id })).filter(a => a.status === 'sinal_informado')
    .sort((x, y) => String(x.sinalInformadoEm || '').localeCompare(String(y.sinalInformadoEm || '')));
  if (!lista.length) { box.hidden = true; box.innerHTML = ''; return 0; }
  box.hidden = false;
  box.innerHTML = `
    <div class="pendencias-titulo">💰 ${lista.length} pagamento${lista.length !== 1 ? 's' : ''} de sinal para confirmar</div>
    <div class="pendencias-sub">O cliente avisou que pagou o Pix. Confira no seu banco e confirme; sem a sua confirmação o agendamento fica pendente.</div>
    ${lista.map(a => `
      <div class="pendencia-item">
        <div class="pendencia-info">
          <div class="pendencia-quando">${escapeHtml(a.clienteNome)} · ${formatarMoeda(a.sinalValor)}</div>
          <div class="pendencia-det">${formatarDataCurta(a.dataChave)} às ${escapeHtml(a.horario)} · ${(a.servicos || []).map(x => escapeHtml(x.nome)).join(' + ')}${a.sinalInformadoEm ? ' · informou às ' + new Date(a.sinalInformadoEm).toLocaleTimeString('pt-BR', { hour: '2-digit', minute: '2-digit' }) : ''}</div>
        </div>
        <div class="pendencia-acoes">
          <button class="pag-confirmar pend-concluir" data-id="${escapeHtml(a.id)}">✓ Confirmar</button>
          <button class="pag-recusar" data-id="${escapeHtml(a.id)}">✕ Recusar</button>
        </div>
      </div>`).join('')}`;
  $$('#pagamentos-confirmar .pag-confirmar').forEach(b => b.addEventListener('click', () => confirmarSinal(b.dataset.id)));
  $$('#pagamentos-confirmar .pag-recusar').forEach(b => b.addEventListener('click', () => recusarSinal(b.dataset.id)));
  return lista.length;
}

// Negócio novo ainda sem NENHUM profissional ativo: o link do cliente mostra "Nenhum profissional disponível". Avisa o dono logo
// na abertura do painel (só quem administra tudo) e leva direto ao cadastro.
function renderizarPrimeirosPassos() {
  const box = $('#primeiros-passos');
  if (!box) return;
  const admin = state.papel.verTodos && state.papel.gerirNegocio;
  const semProfissional = !Object.values(state.profissionais).some((p) => p.ativo !== false);
  if (!admin || !semProfissional) { box.hidden = true; box.innerHTML = ''; return; }
  box.hidden = false;
  box.innerHTML = `
    <div class="pendencias-titulo">👋 Falta um passo para receber agendamentos</div>
    <div class="pendencias-sub">Seu link ainda não aceita agendamentos porque não há nenhum profissional cadastrado. Cadastre quem atende (pode ser você mesmo).</div>
    <div class="pendencia-acoes" style="margin-top:10px;"><button type="button" id="btn-primeiro-prof" class="btn-acao">+ Cadastrar profissional</button></div>`;
  $('#btn-primeiro-prof').onclick = () => modalProfissional();
}

function renderizarPendencias() {
  renderizarPerguntaEquipe();
  renderizarPrimeirosPassos();
  const lista = atendimentosParaResolver(state.agendamentos, new Date(), MARGEM_PENDENCIA_MIN);
  const totalPagamentos = renderizarPagamentos();
  const totalSelo = lista.length + totalPagamentos;
  const navDash = document.querySelector('.nav-item[data-view="dashboard"]');
  if (navDash) {
    let selo = navDash.querySelector('.nav-selo');
    if (totalSelo && !selo) { selo = document.createElement('span'); selo.className = 'nav-selo'; navDash.appendChild(selo); }
    if (selo) { if (totalSelo) selo.textContent = totalSelo; else selo.parentNode.removeChild(selo); }
  }
  renderizarRetornos();
  const box = $('#pendencias-resolver');
  if (!box) return;
  if (!lista.length) { box.hidden = true; box.innerHTML = ''; return; }
  const hojeChave = dataParaChave(new Date());
  box.hidden = false;
  box.innerHTML = `
    <div class="pendencias-titulo">⚠️ ${lista.length} atendimento${lista.length !== 1 ? 's' : ''} para resolver</div>
    <div class="pendencias-sub">O horário já passou e ainda estão como "confirmado". Só os concluídos entram no faturamento.</div>
    ${lista.map(a => `
      <div class="pendencia-item">
        <div class="pendencia-info">
          <div class="pendencia-quando">${a.dataChave === hojeChave ? 'Hoje' : formatarDataCurta(a.dataChave)} às ${escapeHtml(a.horario)} · ${escapeHtml(a.clienteNome)}</div>
          <div class="pendencia-det">${(a.servicos || []).map(x => escapeHtml(x.nome)).join(' + ')} · ${formatarMoeda(a.valorTotal)} · ${escapeHtml(a.profissionalNome || '')}</div>
        </div>
        <div class="pendencia-acoes">
          <button class="pend-concluir" data-id="${escapeHtml(a.id)}">✓ Concluir</button>
          <button class="pend-faltou" data-id="${escapeHtml(a.id)}">✕ Faltou</button>
        </div>
      </div>`).join('')}`;
  $$('#pendencias-resolver .pend-concluir').forEach(b => b.addEventListener('click', () => concluirAgendamento(b.dataset.id)));
  $$('#pendencias-resolver .pend-faltou').forEach(b => b.addEventListener('click', () => cancelarAgendamento(b.dataset.id, 'nao-compareceu')));
}
// o tempo passa mesmo sem nenhuma alteração no banco: reavalia a cada minuto
setInterval(() => { if (state.dadosCarregados) renderizarPendencias(); }, 60000);

// ---- Retorno inteligente: clientes que passaram do tempo em que costumam voltar (fichas com `retornoEm` vencido; ver api/_lib/retorno.js)
const JANELA_RETORNO_DIAS = 120;       // depois de 4 meses sem voltar, deixa de aparecer aqui (já virou "cliente perdido")
function chaveDiasDepois(n) { const d = new Date(); d.setDate(d.getDate() + n); return dataParaChave(d); }

async function carregarRetornos() {
  if (!state.papel.verTodos) return;                  // as fichas do dono são as únicas que ele lê; sócio tem as próprias
  try {
    const snap = await getDocs(query(collection(db, 'barbearias', state.barbeariaId, 'clientes'),
      where('donoVe', '==', true), where('retornoEm', '>=', chaveDiasAtras(JANELA_RETORNO_DIAS)), where('retornoEm', '<=', dataParaChave(new Date()))));
    state.retornos = snap.docs.map((d) => ({ id: d.id, ...d.data() }));
  } catch (err) {
    console.error('Erro ao buscar clientes para chamar de volta:', err);
    state.retornos = [];
  }
  renderizarRetornos();
}

function renderizarRetornos() {
  const box = $('#retorno-chamar');
  if (!box) return;
  const hoje = dataParaChave(new Date());
  const ocupados = new Set(Object.values(state.agendamentos).filter((a) => a.dataChave >= hoje && ['confirmado', 'aguardando_sinal', 'sinal_informado'].includes(a.status)).map((a) => a.clienteWhatsapp));
  const lista = (state.retornos || [])
    .filter((c) => c.whatsapp && !ocupados.has(c.whatsapp) && !(c.retornoAdiadoAte && c.retornoAdiadoAte > hoje))
    .sort((a, b) => String(b.retornoEm).localeCompare(String(a.retornoEm)))      // quem passou do prazo há menos tempo (mais fácil de voltar) primeiro
    .slice(0, 8);
  if (!lista.length) { box.hidden = true; box.innerHTML = ''; return; }
  const diasDesde = (c) => { const u = (c.ultimasVisitas || []).slice(-1)[0]; return u ? Math.round((Date.now() - Date.parse(u + 'T12:00:00')) / 86400000) : null; };
  box.hidden = false;
  box.innerHTML = `
    <div class="pendencias-titulo">👋 ${lista.length} cliente${lista.length !== 1 ? 's' : ''} para chamar de volta</div>
    <div class="pendencias-sub">Passaram do tempo em que costumam voltar e não têm horário marcado.</div>
    ${lista.map((c) => {
      const dias = diasDesde(c);
      const msg = 'Oi ' + (String(c.nome || '').split(' ')[0] || '') + '! Aqui é da ' + (state.barbearia.nome || '') + '. Faz um tempinho que você não passa por aqui. Quer marcar um horário? ' + location.origin + '/' + state.barbeariaId;
      return `
      <div class="pendencia-item">
        <div class="pendencia-info">
          <div class="pendencia-quando">${escapeHtml(c.nome || 'Cliente')}</div>
          <div class="pendencia-det">${c.cadenciaPersonalizada ? 'costuma voltar a cada ~' + c.cadenciaDias + ' dias' : 'sem histórico: prazo padrão de ' + c.cadenciaDias + ' dias'}${dias !== null ? ' · última visita há ' + dias + ' dias' : ''}</div>
        </div>
        <div class="pendencia-acoes">
          <a class="pend-concluir ret-whats" data-id="${escapeHtml(c.id)}" target="_blank" rel="noopener" href="https://wa.me/${encodeURIComponent(c.whatsapp)}?text=${encodeURIComponent(msg)}" style="text-decoration:none;">💬 Chamar</a>
          <button class="pend-faltou ret-depois" data-id="${escapeHtml(c.id)}">Depois</button>
        </div>
      </div>`;
    }).join('')}`;
  const adiar = async (id, dias) => {
    const c = state.retornos.find((x) => x.id === id);
    if (c) c.retornoAdiadoAte = chaveDiasDepois(dias);
    renderizarRetornos();
    try { await updateDoc(doc(db, 'barbearias', state.barbeariaId, 'clientes', id), { retornoAdiadoAte: chaveDiasDepois(dias) }); }
    catch (err) { console.error('Erro ao adiar o retorno:', err); }
  };
  $$('#retorno-chamar .ret-whats').forEach((a) => a.addEventListener('click', () => adiar(a.dataset.id, 14)));      // abriu o WhatsApp: não repete por 2 semanas
  $$('#retorno-chamar .ret-depois').forEach((b) => b.addEventListener('click', () => adiar(b.dataset.id, 7)));
}

// Avisa o cliente (push no app dele) do que o estabelecimento acabou de fazer. Melhor esforço, sem travar a tela:
// o servidor confere no banco se aquilo realmente aconteceu e monta o texto.
async function avisarCliente(agendamentoId, tipo) {
  try {
    await fetch('/api/recorrencia', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ idToken: await auth.currentUser.getIdToken(), action: 'avisar-cliente', agendamentoId, tipo })
    });
  } catch (_) { /* sem rede: o cliente só não recebe o aviso */ }
}

async function confirmarSinal(id) {
  try {
    await updateDoc(doc(db, 'barbearias', state.barbeariaId, 'agendamentos', id), { status: 'confirmado', sinalConfirmadoEm: new Date().toISOString() });
    fecharModal();
    avisarCliente(id, 'sinal-confirmado');
    toast('Sinal confirmado! Agendamento confirmado. ✓', 'sucesso');
  } catch (err) {
    toast('Erro ao confirmar o pagamento', 'erro');
  }
}

async function recusarSinal(id) {
  if (!confirm('Recusar este pagamento? O agendamento será cancelado e o horário volta a ficar livre.')) return;
  try {
    await updateDoc(doc(db, 'barbearias', state.barbeariaId, 'agendamentos', id), { status: 'cancelado', canceladoEm: new Date().toISOString(), canceladoPor: 'sinal-recusado' });
    fecharModal();
    avisarCliente(id, 'sinal-recusado');
    toast('Pagamento recusado. Horário liberado.', 'sucesso');
  } catch (err) {
    toast('Erro ao recusar o pagamento', 'erro');
  }
}

async function concluirAgendamento(id) {
  try {
    await updateDoc(doc(db, 'barbearias', state.barbeariaId, 'agendamentos', id), {
      status: 'concluido',
      concluidoEm: new Date().toISOString()
    });
    fecharModal();
    toast('Agendamento concluído! 💰', 'sucesso');
  } catch (err) {
    toast('Erro ao concluir', 'erro');
  }
}

async function cancelarAgendamento(id, motivo = null) {
  if (!confirm(motivo === 'nao-compareceu' ? 'Marcar que o cliente não compareceu? O agendamento será cancelado e não entra no faturamento.' : 'Tem certeza que deseja cancelar este agendamento?')) return;
  try {
    await updateDoc(doc(db, 'barbearias', state.barbeariaId, 'agendamentos', id), {
      status: 'cancelado',
      canceladoEm: new Date().toISOString(),
      ...(motivo ? { motivoCancelamento: motivo } : {})
    });
    fecharModal();
    if (!motivo) avisarCliente(id, 'cancelado');          // "cliente faltou" não avisa ninguém
    toast('Agendamento cancelado', 'sucesso');
  } catch (err) {
    toast('Erro ao cancelar', 'erro');
  }
}

// ========================================
// NOVO AGENDAMENTO MANUAL (pelo dono)
// ========================================
function calcularHorariosDisponiveisAdmin(profissionalId, data, duracaoTotal, ignorarId = null) {
  const prof = state.profissionais[profissionalId];
  if (!prof) return [];

  const diaSemana = diasDaSemana()[data.getDay()];
  const horarioTrabalho = (prof.horarioTrabalho && prof.horarioTrabalho[diaSemana])
    || (state.barbearia.horarioFuncionamento && state.barbearia.horarioFuncionamento[diaSemana]);

  if (!horarioTrabalho || !horarioTrabalho.ativo) return [];

  const inicio = horaParaMinutos(horarioTrabalho.inicio || '09:00');
  const fim = horaParaMinutos(horarioTrabalho.fim || '20:00');
  const intervalo = 30;
  const dataChave = dataParaChave(data);
  // intervalo (almoço): o do profissional naquele dia ou, se não tiver, o do estabelecimento
  const pausa = pausaDoDia(prof.horarioTrabalho && prof.horarioTrabalho[diaSemana], state.barbearia.horarioFuncionamento && state.barbearia.horarioFuncionamento[diaSemana]);

  const ocupados = Object.entries(state.agendamentos)
    .filter(([id, a]) => a.profissionalId === profissionalId && a.dataChave === dataChave && a.status !== 'cancelado' && id !== ignorarId)
    .map(([id, a]) => ({ inicio: horaParaMinutos(a.horario), fim: horaParaMinutos(a.horario) + a.duracaoMin }));

  const bloqueios = (prof.bloqueios && prof.bloqueios[dataChave]) || [];

  const agora = new Date();
  const ehHoje = dataChave === dataParaChave(agora);
  const minutosAgora = agora.getHours() * 60 + agora.getMinutes();

  const slots = [];
  for (let m = inicio; m + duracaoTotal <= fim; m += intervalo) {
    if (ehHoje && m < minutosAgora) continue;
    const hora = minutosParaHora(m);
    const slotInicio = m, slotFim = m + duracaoTotal;
    const ocupado = ocupados.some(o => slotInicio < o.fim && slotFim > o.inicio);
    if (ocupado) continue;
    if (bloqueios.includes(hora)) continue;
    if (pausa && slotInicio < pausa.fim && slotFim > pausa.ini) continue;
    slots.push(hora);
  }
  return slots;
}

function modalNovoAgendamento() {
  carregarClientes().catch((err) => console.error('Erro ao carregar clientes:', err));   // para o autocompletar (sem travar a janela)
  const profsAtivos = profissionaisDoMeuLado().filter(([id, p]) => p.ativo !== false);
  const servicosAtivos = Object.entries(state.servicos)
    .filter(([id, s]) => s.ativo !== false)
    .sort((a, b) => (a[1].ordem || 0) - (b[1].ordem || 0));
  const hojeStr = dataParaChave(new Date());

  const corpo = `
    <div class="input-grupo">
      <label class="input-label">BUSCAR CLIENTE EXISTENTE</label>
      <input type="text" id="nag-busca-cliente" class="input" placeholder="Nome ou WhatsApp..." autocomplete="off">
      <div id="nag-sugestoes-cliente" class="nag-sugestoes hidden"></div>
    </div>
    <div class="form-grid">
      <div class="input-grupo">
        <label class="input-label">NOME DO CLIENTE</label>
        <input type="text" id="nag-cliente-nome" class="input" placeholder="Nome completo">
      </div>
      <div class="input-grupo">
        <label class="input-label">WHATSAPP</label>
        <input type="tel" id="nag-cliente-whatsapp" class="input" placeholder="(21) 98765-4321">
      </div>
    </div>
    <div class="input-grupo">
      <label class="input-label">SERVIÇOS</label>
      ${servicosAtivos.length === 0 ? '<div class="campo-help">Nenhum serviço cadastrado ainda.</div>' : `
        <div class="nag-servicos-lista">
          ${servicosAtivos.map(([id, s]) => `
            <label class="nag-servico-item">
              <input type="checkbox" class="nag-servico-check" value="${id}">
              <span>${escapeHtml(s.nome)} — ${s.duracaoMin} min • ${formatarMoeda(s.preco)}</span>
            </label>
          `).join('')}
        </div>
      `}
    </div>
    <div class="input-grupo">
      <label class="input-label">PROFISSIONAL</label>
      <select id="nag-profissional" class="input">
        <option value="">Selecione...</option>
        ${profsAtivos.map(([id, p]) => `<option value="${id}">${escapeHtml(p.nome)}</option>`).join('')}
      </select>
      <small id="nag-prof-ajuda" class="campo-help"></small>
    </div>
    <div class="form-grid">
      <div class="input-grupo">
        <label class="input-label">DATA</label>
        <input type="date" id="nag-data" class="input" min="${hojeStr}" value="${hojeStr}">
      </div>
      <div class="input-grupo">
        <label class="input-label">HORÁRIO</label>
        <select id="nag-horario" class="input" disabled>
          <option value="">Escolha serviço, profissional e data</option>
        </select>
      </div>
    </div>
    <div class="input-grupo nag-fixo">
      <label class="nag-servico-item" style="cursor:pointer;">
        <input type="checkbox" id="nag-repetir">
        <span>🔁 <strong>Cliente fixo</strong> — repetir toda semana neste dia e horário</span>
      </label>
      <div id="nag-repetir-opcoes" hidden style="margin-top:12px;">
        <div class="campo-help" id="nag-repetir-resumo" style="margin-bottom:10px;"></div>
        <label class="nag-servico-item" style="cursor:pointer;">
          <input type="radio" name="nag-modo" value="mensal" checked>
          <span>Todo mês, <strong>automaticamente</strong>, até eu encerrar</span>
        </label>
        <label class="nag-servico-item" style="cursor:pointer;">
          <input type="radio" name="nag-modo" value="ate">
          <span>Só até a data:</span>
          <input type="date" id="nag-ate" class="input" style="max-width:170px;">
        </label>
        <button type="button" id="nag-ver-datas" class="btn-acao-secundario" style="margin-top:10px;">Ver as datas</button>
        <div id="nag-datas-previa" style="margin-top:10px;"></div>
      </div>
    </div>
  `;
  const rodape = `
    <button class="btn-acao-secundario" id="modal-cancel">Cancelar</button>
    <button class="btn-acao" id="modal-salvar">Criar agendamento</button>
  `;
  abrirModal('Novo agendamento', corpo, rodape);

  $('#modal-cancel').addEventListener('click', fecharModal);

  $('#nag-busca-cliente').addEventListener('input', (e) => {
    const termo = e.target.value.trim().toLowerCase();
    const sugestoesEl = $('#nag-sugestoes-cliente');
    if (termo.length < 2) {
      sugestoesEl.classList.add('hidden');
      sugestoesEl.innerHTML = '';
      return;
    }
    const matches = Object.entries(state.clientes)
      .filter(([whats, c]) => (c.nome || '').toLowerCase().includes(termo) || whats.includes(termo))
      .slice(0, 6);
    if (matches.length === 0) {
      sugestoesEl.classList.add('hidden');
      sugestoesEl.innerHTML = '';
      return;
    }
    sugestoesEl.innerHTML = matches.map(([whats, c]) => `
      <div class="nag-sugestao-item" data-whats="${whats}" data-nome="${escapeHtml(c.nome)}">${escapeHtml(c.nome)} • ${escapeHtml(formatarWhatsapp(whats))}</div>
    `).join('');
    sugestoesEl.classList.remove('hidden');
    sugestoesEl.querySelectorAll('.nag-sugestao-item').forEach(item => {
      item.addEventListener('click', () => {
        $('#nag-cliente-nome').value = item.dataset.nome;
        $('#nag-cliente-whatsapp').value = formatarWhatsapp(item.dataset.whats);
        sugestoesEl.classList.add('hidden');
        $('#nag-busca-cliente').value = '';
      });
    });
  });

  $$('#modal-body .nag-servico-check').forEach(chk => chk.addEventListener('change', () => {
    atualizarProfissionaisNovoAgendamento();   // só quem realiza TODOS os serviços marcados
    atualizarHorariosNovoAgendamento();
  }));
  $('#nag-profissional').addEventListener('change', atualizarHorariosNovoAgendamento);
  $('#nag-data').addEventListener('change', atualizarHorariosNovoAgendamento);

  $('#nag-repetir').addEventListener('change', (e) => {
    $('#nag-repetir-opcoes').hidden = !e.target.checked;
    $('#modal-salvar').textContent = e.target.checked ? 'Criar horário fixo' : 'Criar agendamento';
    if (e.target.checked) atualizarResumoHorarioFixo();
  });
  ['#nag-data', '#nag-horario'].forEach((sel) => $(sel).addEventListener('change', () => { if ($('#nag-repetir').checked) atualizarResumoHorarioFixo(); }));
  $('#nag-ver-datas').addEventListener('click', verDatasHorarioFixo);
  $('#modal-salvar').addEventListener('click', salvarNovoAgendamento);
}

// Profissionais ativos que realizam todos os serviços marcados no modal.
function profissionaisElegiveisNovoAgendamento() {
  const servicoIds = $$('#modal-body .nag-servico-check:checked').map(c => c.value);
  return profissionaisDoMeuLado()
    .filter(([, p]) => p.ativo !== false)
    .filter(([pid]) => servicoIds.every(sid => profissionalRealizaServico(state.servicos[sid], pid)));
}

function atualizarProfissionaisNovoAgendamento() {
  const select = $('#nag-profissional');
  const ajuda = $('#nag-prof-ajuda');
  const atual = select.value;
  const elegiveis = profissionaisElegiveisNovoAgendamento();

  select.innerHTML = '<option value="">Selecione...</option>' +
    elegiveis.map(([id, p]) => `<option value="${id}">${escapeHtml(p.nome)}</option>`).join('');
  if (elegiveis.some(([id]) => id === atual)) select.value = atual;

  const temServicoMarcado = $$('#modal-body .nag-servico-check:checked').length > 0;
  ajuda.textContent = temServicoMarcado && elegiveis.length === 0
    ? 'Nenhum profissional realiza todos esses serviços juntos. Crie agendamentos separados.'
    : '';
}

function duracaoServicosSelecionadosNovoAgendamento() {
  const profId = ($('#nag-profissional') || {}).value || '';
  return $$('#modal-body .nag-servico-check:checked')
    .map(c => (state.servicos[c.value] ? servicoParaProfissional(state.servicos[c.value], profId).duracaoMin : 0) || 0)
    .reduce((s, d) => s + d, 0);
}

function atualizarHorariosNovoAgendamento() {
  const selectHorario = $('#nag-horario');
  const profId = $('#nag-profissional').value;
  const dataStr = $('#nag-data').value;
  const duracao = duracaoServicosSelecionadosNovoAgendamento();

  if (!profId || !dataStr || duracao === 0) {
    selectHorario.innerHTML = '<option value="">Escolha serviço, profissional e data</option>';
    selectHorario.disabled = true;
    return;
  }

  const slots = calcularHorariosDisponiveisAdmin(profId, chaveParaData(dataStr), duracao);

  if (slots.length === 0) {
    selectHorario.innerHTML = '<option value="">Nenhum horário disponível nessa data</option>';
    selectHorario.disabled = true;
    return;
  }

  selectHorario.innerHTML = '<option value="">Selecione...</option>' + slots.map(h => `<option value="${h}">${h}</option>`).join('');
  selectHorario.disabled = false;
}

async function salvarNovoAgendamento() {
  if ($('#nag-repetir') && $('#nag-repetir').checked) {
    const f = lerFormularioNovoAgendamento();
    if (f.erro) { toast(f.erro, 'erro'); return; }
    await salvarHorarioFixo(f);
    return;
  }

  const nome = $('#nag-cliente-nome').value.trim();
  const whatsappRaw = $('#nag-cliente-whatsapp').value.trim();
  const servicoIds = $$('#modal-body .nag-servico-check:checked').map(c => c.value);
  const profId = $('#nag-profissional').value;
  const dataStr = $('#nag-data').value;
  const horario = $('#nag-horario').value;

  if (!nome) { toast('Digite o nome do cliente', 'erro'); return; }
  const whatsDigitos = whatsappRaw.replace(/\D/g, '');
  if (whatsDigitos.length !== 11 || whatsDigitos[2] !== '9') { toast('Digite um WhatsApp válido com DDD', 'erro'); return; }
  if (servicoIds.length === 0) { toast('Selecione ao menos um serviço', 'erro'); return; }
  if (!profId) { toast('Selecione o profissional', 'erro'); return; }
  if (!servicoIds.every(sid => profissionalRealizaServico(state.servicos[sid], profId))) {
    toast('Esse profissional não realiza todos os serviços escolhidos', 'erro'); return;
  }
  if (!dataStr || !horario) { toast('Selecione data e horário', 'erro'); return; }

  const whatsNorm = '55' + whatsDigitos;
  const servicos = servicoIds.map(id => ({
    id, nome: state.servicos[id].nome, ...servicoParaProfissional(state.servicos[id], profId)   // preço e duração de quem atende
  }));
  const valorTotal = servicos.reduce((s, sv) => s + sv.preco, 0);
  const duracaoMin = servicos.reduce((s, sv) => s + sv.duracaoMin, 0);

  const btn = $('#modal-salvar');
  btn.disabled = true;
  btn.textContent = 'Criando...';

  try {
    // Revalida o horário na hora de salvar (mesma proteção anti-conflito do fluxo público)
    const slotsAtuais = calcularHorariosDisponiveisAdmin(profId, chaveParaData(dataStr), duracaoMin);
    if (!slotsAtuais.includes(horario)) {
      toast('Esse horário acabou de ficar indisponível. Escolha outro.', 'erro');
      atualizarHorariosNovoAgendamento();
      btn.disabled = false;
      btn.textContent = 'Criar agendamento';
      return;
    }

    const clienteRef = doc(db, 'barbearias', state.barbeariaId, 'clientes', whatsNorm);
    const veTodos = state.papel.verTodos;     // quem só vê o próprio profissional não grava a ficha geral (regras do Firestore)
    const clienteSnap = veTodos ? await getDoc(clienteRef) : null;
    if (!veTodos) {
      // o cliente aparece na lista dele pelos próprios agendamentos
    } else if (clienteSnap.exists()) {
      const atual = clienteSnap.data();
      await setDoc(clienteRef, {
        ...atual,
        donoVe: true,
        nome,
        totalAgendamentos: (atual.totalAgendamentos || 0) + 1,
        ultimoAgendamento: new Date().toISOString()
      });
    } else {
      await setDoc(clienteRef, {
        nome,
        whatsapp: whatsNorm,
        donoVe: true,
        primeiraVisita: new Date().toISOString(),
        ultimoAgendamento: new Date().toISOString(),
        totalAgendamentos: 1
      });
    }

    await addDoc(collection(db, 'barbearias', state.barbeariaId, 'agendamentos'), {
      clienteWhatsapp: whatsNorm,
      clienteNome: nome,
      profissionalId: profId,
      profissionalNome: state.profissionais[profId].nome,
      servicos,
      dataChave: dataStr,
      horario,
      duracaoMin,
      valorTotal,
      status: 'confirmado',
      criadoEm: new Date().toISOString(),
      origem: 'dono',
      ...(calcularLembreteAppEm(dataStr, horario, minutosLembrete(state.barbearia)) ? { lembreteAppEm: calcularLembreteAppEm(dataStr, horario, minutosLembrete(state.barbearia)) } : {}),
      donoVe: state.profissionais[profId].socio !== true     // agendamento na agenda de sócio = privado dele
    });

    toast('Agendamento criado', 'sucesso');
    fecharModal();
  } catch (err) {
    console.error('Erro ao criar agendamento:', err);
    toast('Erro ao criar agendamento', 'erro');
    btn.disabled = false;
    btn.textContent = 'Criar agendamento';
  }
}


// ========================================
// CLIENTE FIXO (horário que se repete toda semana)
// ========================================
// Quem decide e grava tudo é o servidor (api/recorrencia.js): ele confere cada data contra
// conflitos e renova sozinho todo mês. Aqui só se monta a tela.
const NOMES_DIA_FIXO = ['Todo domingo', 'Toda segunda-feira', 'Toda terça-feira', 'Toda quarta-feira', 'Toda quinta-feira', 'Toda sexta-feira', 'Todo sábado'];

async function chamarRecorrencia(action, dados = {}) {
  const resp = await fetch('/api/recorrencia', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ idToken: await auth.currentUser.getIdToken(), action, ...dados })
  });
  const corpo = await resp.json().catch(() => ({}));
  if (!resp.ok) throw new Error(corpo.erro || 'Não foi possível concluir. Tente de novo.');
  return corpo;
}

function formatarDataCurta(chave) {
  const [, m, d] = chave.split('-');
  return d + '/' + m;
}

// Lê e valida o formulário de novo agendamento. Devolve { erro } ou os dados já normalizados.
function lerFormularioNovoAgendamento() {
  const nome = $('#nag-cliente-nome').value.trim();
  const whatsDigitos = $('#nag-cliente-whatsapp').value.replace(/\D/g, '');
  const servicoIds = $$('#modal-body .nag-servico-check:checked').map((c) => c.value);
  const profId = $('#nag-profissional').value;
  const dataStr = $('#nag-data').value;
  const horario = $('#nag-horario').value;

  if (!nome) return { erro: 'Digite o nome do cliente' };
  if (whatsDigitos.length !== 11 || whatsDigitos[2] !== '9') return { erro: 'Digite um WhatsApp válido com DDD' };
  if (servicoIds.length === 0) return { erro: 'Selecione ao menos um serviço' };
  if (!profId) return { erro: 'Selecione o profissional' };
  if (!servicoIds.every((sid) => profissionalRealizaServico(state.servicos[sid], profId))) return { erro: 'Esse profissional não realiza todos os serviços escolhidos' };
  if (!dataStr || !horario) return { erro: 'Selecione data e horário' };
  return { nome, whatsNorm: '55' + whatsDigitos, servicoIds, profId, dataStr, horario };
}

function dadosDoHorarioFixo(f) {
  const modo = ($('input[name="nag-modo"]:checked') || {}).value === 'ate' ? 'ate' : 'mensal';
  return {
    clienteNome: f.nome, clienteWhatsapp: f.whatsNorm, profissionalId: f.profId, servicosIds: f.servicoIds,
    dataInicio: f.dataStr, horario: f.horario, modo, ate: modo === 'ate' ? $('#nag-ate').value : null
  };
}

function atualizarResumoHorarioFixo() {
  const dataStr = $('#nag-data').value;
  const horario = $('#nag-horario').value;
  const alvo = $('#nag-repetir-resumo');
  if (!dataStr || !horario) { alvo.textContent = 'Escolha a data e o horário acima: eles viram o dia da semana e a hora fixos.'; return; }
  alvo.innerHTML = '<strong>' + NOMES_DIA_FIXO[chaveParaData(dataStr).getDay()] + ' às ' + escapeHtml(horario) + '</strong>, a partir de ' + formatarDataCurta(dataStr) + '.';
  $('#nag-datas-previa').innerHTML = '';
}

async function verDatasHorarioFixo() {
  const f = lerFormularioNovoAgendamento();
  if (f.erro) { toast(f.erro, 'erro'); return; }
  const modo = dadosDoHorarioFixo(f);
  if (modo.modo === 'ate' && !modo.ate) { toast('Escolha a data final', 'erro'); return; }

  const btn = $('#nag-ver-datas');
  btn.disabled = true;
  btn.textContent = 'Conferindo…';
  try {
    const r = await chamarRecorrencia('previa', modo);
    const linhas = r.datas.map((d) => d.ok
      ? '<div style="color:var(--success);">✓ ' + formatarDataCurta(d.dataChave) + (d.jaExiste ? ' (já existe)' : '') + '</div>'
      : '<div style="color:var(--warning);">⚠ ' + formatarDataCurta(d.dataChave) + ' — ' + escapeHtml(d.motivo) + ' (será pulada)</div>').join('');
    $('#nag-datas-previa').innerHTML =
      '<div style="background:var(--surface-2);border:1px solid var(--border);border-radius:10px;padding:12px;font-size:13px;line-height:1.7;">' + (linhas || 'Nenhuma data neste período.') + '</div>' +
      '<div class="campo-help" style="margin-top:8px;">' + (r.renovaAutomatico
        ? 'Depois disso, o sistema agenda o mês seguinte sozinho (a partir do dia 20). Datas puladas são tentadas de novo se o horário vagar.'
        : 'O horário fixo termina na data escolhida.') + '</div>';
  } catch (err) {
    toast(err.message, 'erro');
  } finally {
    btn.disabled = false;
    btn.textContent = 'Ver as datas';
  }
}

async function salvarHorarioFixo(f) {
  const btn = $('#modal-salvar');
  const dados = dadosDoHorarioFixo(f);
  if (dados.modo === 'ate' && !dados.ate) { toast('Escolha a data final', 'erro'); return; }

  btn.disabled = true;
  btn.textContent = 'Criando…';
  try {
    const r = await chamarRecorrencia('criar', dados);
    const puladas = r.puladas.length
      ? ' ' + r.puladas.length + ' data' + (r.puladas.length > 1 ? 's' : '') + ' sem vaga ' + (r.puladas.length > 1 ? 'foram puladas' : 'foi pulada') + ' (' + r.puladas.map((p) => formatarDataCurta(p.dataChave)).join(', ') + ').'
      : '';
    toast('🔁 Horário fixo criado: ' + r.criadas.length + ' agendamento' + (r.criadas.length > 1 ? 's' : '') + '.' + puladas, 'sucesso');
    fecharModal();
  } catch (err) {
    toast(err.message, 'erro');
    btn.disabled = false;
    btn.textContent = 'Criar agendamento';
  }
}

// Lista dos clientes fixos, com opção de encerrar cada um.
async function modalHorariosFixos() {
  abrirModal('🔁 Horários fixos', '<div class="vazio-msg">Carregando…</div>');
  try {
    const { series } = await chamarRecorrencia('listar');
    if (series.length === 0) {
      abrirModal('🔁 Horários fixos', '<div class="vazio-msg">Nenhum cliente fixo ainda.<br><small>Em "+ Novo agendamento", marque "Cliente fixo".</small></div>');
      return;
    }
    const corpo = series.map((s) => {
      const prof = state.profissionais[s.profissionalId];
      const quando = s.modo === 'ate' && s.ate ? 'até ' + formatarDataCurta(s.ate) : 'renova todo mês automaticamente';
      const avisos = (s.alerta ? '<div style="color:var(--danger);font-size:12px;margin-top:6px;">⚠ ' + escapeHtml(s.alerta) + '</div>' : '') +
        (s.puladas.length ? '<div style="color:var(--warning);font-size:12px;margin-top:6px;">⚠ Sem vaga em: ' + s.puladas.map((p) => formatarDataCurta(p.dataChave)).join(', ') + ' (tento de novo se vagar)</div>' : '');
      return '<div class="item-card" data-serie="' + escapeHtml(s.id) + '" style="margin-bottom:10px;">' +
        '<div class="item-card-header"><div style="flex:1;">' +
        '<div class="item-card-titulo">' + escapeHtml(s.clienteNome) + '</div>' +
        '<div class="item-card-sub">' + NOMES_DIA_FIXO[s.diaSemana] + ' às ' + escapeHtml(s.horario) + (prof ? ' • ' + escapeHtml(prof.nome.split(' ')[0]) : '') + '</div>' +
        '<div class="item-card-sub">' + escapeHtml((s.servicos || []).join(' + ')) + '</div>' +
        '<div class="item-card-sub">' + s.proximas + ' agendamento' + (s.proximas !== 1 ? 's' : '') + ' pela frente • ' + escapeHtml(quando) + '</div>' +
        avisos + '</div></div>' +
        '<div class="item-card-actions"><button class="btn-mini perigo" data-acao="encerrar-fixo">Encerrar horário fixo</button></div></div>';
    }).join('');
    abrirModal('🔁 Horários fixos', corpo);

    $$('#modal-body [data-acao="encerrar-fixo"]').forEach((btn) => btn.addEventListener('click', async () => {
      const id = btn.closest('[data-serie]').dataset.serie;
      const s = series.find((x) => x.id === id);
      if (!confirm('Encerrar o horário fixo de ' + s.clienteNome + '? Os ' + s.proximas + ' agendamento(s) que ainda não aconteceram serão cancelados.')) return;
      btn.disabled = true;
      try {
        const r = await chamarRecorrencia('encerrar', { serieId: id });
        toast('Horário fixo encerrado. ' + r.canceladas + ' agendamento' + (r.canceladas !== 1 ? 's' : '') + ' cancelado' + (r.canceladas !== 1 ? 's' : '') + '.', 'sucesso');
        modalHorariosFixos();
      } catch (err) { toast(err.message, 'erro'); btn.disabled = false; }
    }));
  } catch (err) {
    abrirModal('🔁 Horários fixos', '<div class="vazio-msg">' + escapeHtml(err.message) + '</div>');
  }
}

// Ao abrir o painel, renova os horários fixos (reforço da rotina diária; é idempotente).
async function renovarHorariosFixos() {
  try {
    if (Date.now() - Number(localStorage.getItem('ap_renovou_em') || 0) < 4 * 3600 * 1000) return;
  } catch (_) { /* sem armazenamento: renova sempre */ }
  try {
    const r = await chamarRecorrencia('renovar');
    try { localStorage.setItem('ap_renovou_em', String(Date.now())); } catch (_) { /* ok */ }
    if (r.criadas > 0) toast('🔁 Horários fixos renovados: ' + r.criadas + ' novo' + (r.criadas > 1 ? 's' : '') + ' agendamento' + (r.criadas > 1 ? 's' : ''), 'sucesso');
    else if (r.erros > 0) toast('⚠ Um horário fixo precisa de atenção. Veja em "Horários fixos".', 'erro');
  } catch (err) { console.error('Renovação dos horários fixos:', err.message); }
}

function enviarLembreteWhatsapp(a) {
  const data = chaveParaData(a.dataChave);
  const dataStr = formatarDataLonga(data);
  const servicosStr = (a.servicos || []).map(s => s.nome).join(' + ');
  const msg = encodeURIComponent(
    `Olá ${a.clienteNome.split(' ')[0]}! 👋\n\n` +
    `Passando pra lembrar do seu horário na *${state.barbearia.nome}*:\n\n` +
    `📅 ${dataStr}\n` +
    `⏰ ${a.horario}\n` +
    `✂️ ${servicosStr}\n` +
    `👤 Com ${a.profissionalNome}\n\n` +
    `Te esperamos! Qualquer coisa, é só responder por aqui. 😊`
  );
  const url = `https://wa.me/${encodeURIComponent(a.clienteWhatsapp)}?text=${msg}`;
  window.open(url, '_blank');

  // Marca lembrete como enviado se ainda não tiver sido (e se vier do modal de detalhes)
  if (a.id && !a.lembreteEnviado) {
    marcarLembreteEnviado(a.id);
  }
}

// ========================================
// VIEW: SERVIÇOS (CRUD)
// ========================================
// Serviço que é SÓ do sócio logado (profissionaisIds = [ele])
function servicoEhMeu(s) {
  const ids = Array.isArray(s.profissionaisIds) ? s.profissionaisIds : [];
  return ids.length === 1 && ids[0] === state.papel.profissionalId;
}

function renderizarServicos() {
  const lista = Object.entries(state.servicos)
    .map(([id, s]) => ({ ...s, id }))
    .sort((a, b) => (a.ordem || 0) - (b.ordem || 0));

  if (lista.length === 0) {
    $('#lista-servicos-admin').innerHTML = '<div class="vazio-msg">Nenhum serviço cadastrado. Clique em "+ Novo serviço" para começar.</div>';
    return;
  }

  $('#lista-servicos-admin').innerHTML = lista.map(s => `
    <div class="item-card" data-id="${s.id}">
      <div class="item-card-header">
        ${fotoServicoValida(s.foto)
          ? `<div class="item-card-emoji"><img src="${s.foto}" alt="" class="item-card-foto"></div>`
          : ''}
        <div style="flex:1;">
          <div class="item-card-titulo">${escapeHtml(s.nome)}</div>
          <div class="item-card-sub">${s.duracaoMin} min • ${formatarMoeda(s.preco)}${temPrecoPorProfissional(s) ? ' • preços por profissional' : ''}</div>
          ${textoQuemRealiza(s)}
        </div>
        ${s.ativo === false ? '<span class="tag-inativo">Inativo</span>' : ''}
      </div>
      <div class="item-card-actions">
        ${souDono() || servicoEhMeu(s) ? `<button class="btn-mini" data-acao="editar">Editar</button>
        <button class="btn-mini perigo" data-acao="deletar">Excluir</button>` : '<span class="item-card-sub">Serviço do estabelecimento</span>'}
      </div>
    </div>
  `).join('');

  $$('#lista-servicos-admin .item-card').forEach(card => {
    const id = card.dataset.id;
    const bEditar = card.querySelector('[data-acao="editar"]'), bApagar = card.querySelector('[data-acao="deletar"]');
    if (bEditar) bEditar.addEventListener('click', () => modalServico(id));
    if (bApagar) bApagar.addEventListener('click', () => deletarServico(id));
  });
}

// Linha extra no card do serviço quando ele é restrito a certos profissionais.
function textoQuemRealiza(s) {
  const ids = Array.isArray(s.profissionaisIds) ? s.profissionaisIds : [];
  if (ids.length === 0) return '';
  const nomes = ids.map((pid) => state.profissionais[pid]).filter(Boolean).map((p) => String(p.nome || '').split(' ')[0]);
  const texto = nomes.length ? `Só com ${nomes.join(', ')}` : '⚠️ Nenhum profissional ativo realiza este serviço';
  return `<div class="item-card-sub" style="color:var(--accent);">${escapeHtml(texto)}</div>`;
}

// Prepara a foto no próprio navegador antes de guardar: recorte QUADRADO centralizado, 400x400,
// JPEG, reduzindo a qualidade até caber no limite. Assim a foto fica leve (dezenas de KB) e dá
// pra guardá-la junto do serviço no banco, sem serviço de armazenamento pago.
async function prepararFotoServico(arquivo, { contido = false } = {}) {
  if (!arquivo || !String(arquivo.type).startsWith('image/')) throw new Error('Escolha um arquivo de imagem (foto).');
  if (arquivo.size > 15 * 1024 * 1024) throw new Error('A foto é grande demais (máximo 15 MB).');

  const urlTemp = URL.createObjectURL(arquivo);
  try {
    const img = await new Promise((ok, falha) => {
      const el = new Image();
      el.onload = () => ok(el);
      el.onerror = () => falha(new Error('Não consegui abrir essa imagem. Tente outra foto.'));
      el.src = urlTemp;
    });

    const lado = 400;
    const menor = Math.min(img.naturalWidth, img.naturalHeight);
    const canvas = document.createElement('canvas');
    canvas.width = canvas.height = lado;
    const ctx = canvas.getContext('2d');
    ctx.fillStyle = '#ffffff';                 // fundo branco: PNG transparente não vira preto no JPEG
    ctx.fillRect(0, 0, lado, lado);
    if (contido) {                              // logo: cabe inteira no quadrado, centralizada (sem cortar)
      const escala = Math.min(lado / img.naturalWidth, lado / img.naturalHeight);
      const w = img.naturalWidth * escala, h = img.naturalHeight * escala;
      ctx.drawImage(img, (lado - w) / 2, (lado - h) / 2, w, h);
    } else {
      ctx.drawImage(img, (img.naturalWidth - menor) / 2, (img.naturalHeight - menor) / 2, menor, menor, 0, 0, lado, lado);
    }

    for (let qualidade = 0.78; qualidade >= 0.38; qualidade -= 0.08) {
      const dataUrl = canvas.toDataURL('image/jpeg', qualidade);
      if (dataUrl.length <= 70000 && fotoServicoValida(dataUrl)) return dataUrl;
    }
    throw new Error('Essa foto ficou pesada demais mesmo reduzida. Tente outra.');
  } finally {
    URL.revokeObjectURL(urlTemp);
  }
}

function modalServico(id = null) {
  const s = id ? state.servicos[id] : { nome: '', duracaoMin: 30, preco: 0, ativo: true, ordem: Object.keys(state.servicos).length + 1 };
  const profsAtivos = profissionaisDoMeuLado().filter(([, p]) => p.ativo !== false);
  const restritos = Array.isArray(s.profissionaisIds) ? s.profissionaisIds : [];
  const marcado = (pid) => restritos.length === 0 || restritos.includes(pid);
  const doSocio = state.papel.papel === 'socio';      // sócio: o serviço é só dele (a API grava; o catálogo do dono não muda)
  const blocoProfissionais = (doSocio || profsAtivos.length === 0) ? '' : `
    <div class="input-grupo">
      <label class="input-label">QUEM REALIZA ESTE SERVIÇO?</label>
      <div class="nag-servicos-lista">
        ${profsAtivos.map(([pid, p]) => `
          <label class="nag-servico-item">
            <input type="checkbox" class="serv-prof-check" value="${escapeHtml(pid)}" ${marcado(pid) ? 'checked' : ''}>
            <span>${escapeHtml(p.nome)}</span>
          </label>`).join('')}
      </div>
      <small class="campo-help">Deixe todos marcados se qualquer profissional faz este serviço. Desmarque quem NÃO faz: o cliente só poderá agendar com quem estiver marcado.</small>
    </div>`;
  let fotoAtual = fotoServicoValida(s.foto) ? s.foto : '';
  const titulo = id ? 'Editar serviço' : 'Novo serviço';
  const corpo = `
    <div class="input-grupo">
      <label class="input-label">NOME DO SERVIÇO</label>
      <input type="text" id="serv-nome" class="input" value="${escapeHtml(s.nome)}" placeholder="Ex: Corte Masculino">
    </div>
    <div class="form-grid">
      <div class="input-grupo">
        <label class="input-label">DURAÇÃO (MIN)</label>
        <input type="number" id="serv-duracao" class="input" value="${s.duracaoMin}" min="5" step="5">
      </div>
      <div class="input-grupo">
        <label class="input-label">PREÇO PADRÃO (R$)</label>
        <input type="number" id="serv-preco" class="input" value="${s.preco}" min="0" step="0.5">
      </div>
    </div>
    <p class="campo-help" style="margin:-6px 0 14px;">O preço e o tempo padrão valem para TODOS os profissionais. Para um profissional cobrar diferente, ele define o próprio em <strong>Profissionais → Editar → Meus preços</strong> (ou em <strong>Meu perfil</strong>).${temPrecoPorProfissional(s) ? ' <strong>Este serviço já tem preços próprios de alguns profissionais.</strong>' : ''}</p>
    <div class="input-grupo">
      <label class="input-label">FOTO DO SERVIÇO (OPCIONAL)</label>
      <div style="display:flex;gap:14px;align-items:center;">
        <div id="serv-foto-previa" class="foto-previa">${fotoAtual ? `<img src="${fotoAtual}" alt="">` : '<span>Sem foto</span>'}</div>
        <div style="display:flex;flex-direction:column;gap:8px;">
          <label class="btn-acao-secundario" style="cursor:pointer;text-align:center;">Escolher foto<input type="file" id="serv-foto-arquivo" accept="image/*" hidden></label>
          <button type="button" class="btn-acao-perigo" id="serv-foto-remover" ${fotoAtual ? '' : 'hidden'}>Remover foto</button>
        </div>
      </div>
      <small class="campo-help" id="serv-foto-ajuda">Mostre um trabalho bem feito! Sem foto, o cliente vê só o nome, o tempo e o valor. A foto é recortada em quadrado e reduzida automaticamente.</small>
    </div>
    <div class="input-grupo">
      <label style="display:flex;gap:10px;align-items:center;cursor:pointer;">
        <input type="checkbox" id="serv-ativo" ${s.ativo !== false ? 'checked' : ''}>
        <span>Serviço ativo (visível pros clientes)</span>
      </label>
    </div>
    ${blocoProfissionais}
  `;
  const rodape = `
    <button class="btn-acao-secundario" id="modal-cancel">Cancelar</button>
    <button class="btn-acao" id="modal-salvar">Salvar</button>
  `;
  abrirModal(titulo, corpo, rodape);

  // Foto: escolher (já recortada e reduzida) ou remover. Fica só na tela até clicar em Salvar.
  const atualizarPreviaFoto = () => {
    $('#serv-foto-previa').innerHTML = fotoAtual ? `<img src="${fotoAtual}" alt="">` : '<span>Sem foto</span>';
    $('#serv-foto-remover').hidden = !fotoAtual;
  };
  $('#serv-foto-arquivo').addEventListener('change', async (ev) => {
    const arquivo = ev.target.files && ev.target.files[0];
    ev.target.value = '';                           // permite escolher o mesmo arquivo de novo
    if (!arquivo) return;
    $('#serv-foto-ajuda').textContent = 'Preparando a foto…';
    try {
      fotoAtual = await prepararFotoServico(arquivo);
      atualizarPreviaFoto();
      $('#serv-foto-ajuda').textContent = 'Foto pronta! Clique em Salvar para guardar.';
    } catch (err) {
      toast(err.message || 'Não foi possível usar essa foto', 'erro');
      $('#serv-foto-ajuda').textContent = 'Mostre um trabalho bem feito! A foto aparece junto do serviço para o cliente. Ela é recortada em quadrado e reduzida automaticamente.';
    }
  });
  $('#serv-foto-remover').addEventListener('click', () => { fotoAtual = ''; atualizarPreviaFoto(); });

  $('#modal-cancel').addEventListener('click', fecharModal);
  $('#modal-salvar').addEventListener('click', async () => {
    const marcados = $$('#modal-body .serv-prof-check:checked').map((c) => c.value);
    const dados = {
      nome: $('#serv-nome').value.trim(),
      duracaoMin: Number($('#serv-duracao').value),
      preco: Number($('#serv-preco').value),
      foto: fotoAtual,                              // '' = sem foto (usa o ícone)
      ativo: $('#serv-ativo').checked,
      ordem: s.ordem,
      // Todos marcados (ou nenhum profissional cadastrado) = lista vazia = qualquer um faz.
      // Assim, um profissional novo já entra automaticamente nos serviços sem restrição.
      profissionaisIds: marcados.length === profsAtivos.length ? [] : marcados
    };
    if (!dados.nome) { toast('Digite o nome do serviço', 'erro'); return; }
    if (dados.duracaoMin < 5) { toast('Duração mínima de 5 minutos', 'erro'); return; }
    if (!doSocio && profsAtivos.length > 0 && marcados.length === 0) { toast('Marque ao menos um profissional que realiza este serviço', 'erro'); return; }

    try {
      if (doSocio) {
        await chamarEquipe('servico-proprio', { ...(id ? { id } : {}), nome: dados.nome, duracaoMin: dados.duracaoMin, preco: dados.preco, foto: dados.foto, ativo: dados.ativo });
        toast(id ? 'Serviço atualizado' : 'Serviço criado', 'sucesso');
      } else if (id) {
        await updateDoc(doc(db, 'barbearias', state.barbeariaId, 'servicos', id), dados);
        toast('Serviço atualizado', 'sucesso');
      } else {
        await addDoc(collection(db, 'barbearias', state.barbeariaId, 'servicos'), dados);
        toast('Serviço criado', 'sucesso');
      }
      fecharModal();
    } catch (err) {
      toast(err.code ? 'Erro ao salvar' : err.message, 'erro');
    }
  });
}

async function deletarServico(id) {
  if (!confirm(`Excluir o serviço "${state.servicos[id].nome}"?`)) return;
  try {
    if (state.papel.papel === 'socio') await chamarEquipe('servico-proprio', { operacao: 'apagar', id });
    else await deleteDoc(doc(db, 'barbearias', state.barbeariaId, 'servicos', id));
    toast('Serviço excluído', 'sucesso');
  } catch (err) {
    toast('Erro ao excluir', 'erro');
  }
}

// ========================================
// VIEW: PROFISSIONAIS (CRUD)
// ========================================
function renderizarProfissionais() {
  const lista = Object.entries(state.profissionais).map(([id, p]) => ({ ...p, id })).filter((p) => !(souDono() && p.socio));   // sócio não é "meu profissional": aparece só na Equipe

  if (lista.length === 0) {
    $('#lista-profissionais-admin').innerHTML = '<div class="vazio-msg">Nenhum profissional cadastrado.</div>';
    return;
  }

  $('#lista-profissionais-admin').innerHTML = lista.map(p => {
    const agsConcluidos = Object.values(state.agendamentos).filter(a => a.profissionalId === p.id && a.status === 'concluido').length;
    return `
      <div class="item-card" data-id="${p.id}">
        <div class="item-card-header">
          ${avatarCartao(p.foto, p.nome, "background:linear-gradient(135deg,var(--accent),var(--accent-dark));color:#fff;font-family:'Bricolage Grotesque';font-weight:700;")}
          <div style="flex:1;">
            <div class="item-card-titulo">${escapeHtml(p.nome)}</div>
            <div class="item-card-sub">${escapeHtml(p.especialidade || 'Profissional')}</div>
          </div>
          ${p.socio ? '<span class="tag-inativo" style="background:var(--accent);color:#fff;">Sócio</span>' : ''}${p.ativo === false ? '<span class="tag-inativo">Inativo</span>' : ''}
        </div>
        ${p.socio && souDono() ? '<div class="item-card-sub" style="margin:8px 0;">Agenda, clientes e faturamento do sócio são só dele.</div>' : `<div class="item-card-stats">
          <div>
            <div class="item-stat-num">${p.comissao || 0}%</div>
            <div class="item-stat-label">Comissão</div>
          </div>
          <div>
            <div class="item-stat-num">${agsConcluidos}</div>
            <div class="item-stat-label">Atend. recentes</div>
          </div>
        </div>`}
        <div class="item-card-actions">
          ${podeEditarProfissional(p.id) ? '<button class="btn-mini" data-acao="editar">Editar</button>' : ''}
          ${state.papel.verTodos && state.papel.gerirNegocio && !p.socio ? '<button class="btn-mini perigo" data-acao="deletar">Excluir</button>' : ''}
        </div>
      </div>
    `;
  }).join('');

  $$('#lista-profissionais-admin .item-card').forEach(card => {
    const id = card.dataset.id;
    const bEditar = card.querySelector('[data-acao="editar"]'); if (bEditar) bEditar.addEventListener('click', () => modalProfissional(id));
    const bDeletar = card.querySelector('[data-acao="deletar"]'); if (bDeletar) bDeletar.addEventListener('click', () => deletarProfissional(id));
  });
}

// Administrador pleno edita qualquer profissional por inteiro; os demais só o PRÓPRIO, e só nome, especialidade e horário.
function podeEditarProfissional(id) {
  const p = state.papel;
  // dono edita todos MENOS os de sócio (o sócio cuida do dele); funcionário só vê o próprio cadastro
  if (p.verTodos && p.gerirNegocio) return !id || !(state.profissionais[id] || {}).socio;
  return !!id && p.profissionalId === id && p.papel === 'socio';
}

// Pix, sinal e preços de UMA pessoa: o sócio mexe nos DELE; o dono mexe nos dos demais (os de sócio são privados do sócio)
function podeConfigurarPessoa(id) {
  const p = state.papel, pessoa = state.profissionais[id] || {};
  if (souDono()) return !pessoa.socio;
  return p.papel === 'socio' && p.profissionalId === id;
}

async function modalProfissional(id = null) {
  const completo = state.papel.verTodos && state.papel.gerirNegocio;
  if (!podeEditarProfissional(id)) { toast('Você não tem permissão para isso.', 'erro'); return; }
  const configurar = !!id && podeConfigurarPessoa(id);
  let cfg = {};                                       // Pix e sinal da pessoa (documento privado: só ela e, se não for sócio, o dono leem)
  if (configurar) {
    try {
      const snapCfg = await getDoc(doc(db, 'barbearias', state.barbeariaId, 'profissionais', id, 'privado', 'config'));
      cfg = snapCfg.exists() ? snapCfg.data() : {};
    } catch (err) { console.error('Erro ao ler a configuração privada:', err); }
  }
  const p = id ? state.profissionais[id] : {
    nome: '', especialidade: '', comissao: 50, ativo: true,
    horarioTrabalho: diasDaSemana().reduce((acc, dia) => {
      acc[dia] = { ativo: dia !== 'domingo', inicio: '09:00', fim: '18:00' };
      return acc;
    }, {})
  };

  const dias = diasDaSemana();
  const labelsDias = { domingo: 'Domingo', segunda: 'Segunda', terca: 'Terça', quarta: 'Quarta', quinta: 'Quinta', sexta: 'Sexta', sabado: 'Sábado' };

  // Serviços que este profissional realiza. Profissional novo já vem marcado nos
  // serviços sem restrição (que qualquer um faz); nos restritos a outros, não.
  const servicosLista = Object.entries(state.servicos).sort((a, b) => (a[1].ordem || 0) - (b[1].ordem || 0));
  const blocoServicos = (!completo || servicosLista.length === 0) ? '' : `
    <div class="input-grupo">
      <label class="input-label">SERVIÇOS QUE REALIZA</label>
      <div class="nag-servicos-lista">
        ${servicosLista.map(([sid, s]) => `
          <label class="nag-servico-item">
            <input type="checkbox" class="prof-serv-check" value="${escapeHtml(sid)}" ${profissionalRealizaServico(s, id) || (!id && !(s.profissionaisIds && s.profissionaisIds.length)) ? 'checked' : ''}>
            <span>${escapeHtml(s.nome)}${s.ativo === false ? ' (inativo)' : ''}</span>
          </label>`).join('')}
      </div>
      <small class="campo-help">Marque o que este profissional faz. Os clientes só poderão agendar cada serviço com quem estiver marcado.${
        Object.entries(state.profissionais).some(([pid, pr]) => pr.ativo !== false && pid !== id)
          ? ''
          : ' <strong>Você é o único profissional ativo</strong>, então todos os serviços ficam com você — para tirar um serviço do ar, desative-o na aba Serviços.'
      }</small>
    </div>`;

  // Preço/duração e Pix PRÓPRIOS: só o próprio profissional (ou o administrador pleno) mexe, pela API (não pelas regras do banco).
  const pixAtual = cfg.pix || {};
  const sinalAtual = cfg.sinal || { modo: state.papel.papel === 'socio' ? 'desativado' : 'herdar' };
  const servicosAtivos = servicosLista.filter(([, s]) => s.ativo !== false);
  const blocoPrecos = !configurar || servicosAtivos.length === 0 ? '' : `
    <h4 style="margin:20px 0 6px;font-family:'Bricolage Grotesque';font-weight:700;font-size:14px;">${state.papel.papel === 'socio' ? 'Meus preços' : 'Preços desta pessoa'}</h4>
    <p class="campo-help" style="margin:0 0 10px;">Deixe em branco para cobrar o valor padrão do serviço (mostrado em cinza).</p>
    <div class="precos-prof">
      ${servicosAtivos.map(([sid, s]) => {
        const o = precosProfissionalValidos(s.precosProfissional)[id] || {};
        return `<div class="preco-prof-linha" data-sid="${escapeHtml(sid)}" style="display:grid;grid-template-columns:1fr 92px 82px;gap:8px;align-items:center;margin-bottom:8px;">
          <span style="font-size:13px;">${escapeHtml(s.nome)}</span>
          <input type="number" class="input pp-preco" min="0" step="0.5" placeholder="R$ ${Number(s.preco || 0).toFixed(2).replace('.', ',')}" value="${o.preco !== undefined ? o.preco : ''}">
          <input type="number" class="input pp-duracao" min="5" step="5" placeholder="${s.duracaoMin} min" value="${o.duracaoMin !== undefined ? o.duracaoMin : ''}">
        </div>`;
      }).join('')}
      <div class="campo-help" style="display:grid;grid-template-columns:1fr 92px 82px;gap:8px;"><span></span><span>Preço (R$)</span><span>Minutos</span></div>
    </div>`;
  const tiposPix = [['cpf', 'CPF'], ['cnpj', 'CNPJ'], ['telefone', 'Telefone'], ['email', 'E-mail'], ['aleatoria', 'Chave aleatória']];
  const ehSocioLogado = state.papel.papel === 'socio';
  const opcoesSinal = ehSocioLogado
    ? [['desativado', 'Não cobrar sinal'], ['ativo', 'Cobrar sinal por Pix']]
    : [['herdar', 'Seguir o padrão do estabelecimento'], ['ativo', 'Cobrar sinal com a chave Pix desta pessoa'], ['desativado', 'Não cobrar sinal']];
  const blocoSinal = !configurar ? '' : `
    <h4 style="margin:20px 0 6px;font-family:'Bricolage Grotesque';font-weight:700;font-size:14px;">Sinal por Pix</h4>
    <p class="campo-help" style="margin:0 0 10px;">${ehSocioLogado ? 'Você decide se cobra sinal dos seus clientes e em qual chave Pix o dinheiro cai. Ninguém mais vê isso.' : 'Como esta pessoa cobra o sinal nos agendamentos dela.'}</p>
    <div class="input-grupo"><select id="pp-sinal-modo" class="input">${opcoesSinal.map(([v, r]) => `<option value="${v}" ${sinalAtual.modo === v ? 'selected' : ''}>${r}</option>`).join('')}</select></div>
    <div class="form-grid" id="pp-sinal-detalhes">
      <div class="input-grupo"><label class="input-label">VALOR DO SINAL (% DO SERVIÇO)</label><input type="number" id="pp-sinal-perc" class="input" min="10" max="100" step="5" value="${sinalAtual.percentual || 50}"></div>
      <div class="input-grupo"><label class="input-label">PRAZO PARA PAGAR (HORAS)</label><input type="number" id="pp-sinal-prazo" class="input" min="1" max="72" step="1" value="${sinalAtual.prazoHoras || 24}"></div>
    </div>`;
  const blocoPix = !configurar ? '' : `
    <h4 style="margin:20px 0 6px;font-family:'Bricolage Grotesque';font-weight:700;font-size:14px;">${ehSocioLogado ? 'Meu Pix para receber o sinal' : 'Pix para receber o sinal'}</h4>
    <p class="campo-help" style="margin:0 0 10px;">O cliente paga direto para quem vai atender. Necessário se o sinal for cobrado com a chave desta pessoa.</p>
    <div class="form-grid">
      <div class="input-grupo"><label class="input-label">TIPO DA CHAVE</label>
        <select id="pp-pix-tipo" class="input">${tiposPix.map(([v, r]) => `<option value="${v}" ${pixAtual.tipoChave === v ? 'selected' : ''}>${r}</option>`).join('')}</select></div>
      <div class="input-grupo"><label class="input-label">CHAVE PIX</label><input type="text" id="pp-pix-chave" class="input" value="${escapeHtml(pixAtual.chavePix || '')}"></div>
    </div>
    <div class="form-grid">
      <div class="input-grupo"><label class="input-label">NOME DE QUEM RECEBE</label><input type="text" id="pp-pix-nome" class="input" value="${escapeHtml(pixAtual.nomeRecebedor || '')}" placeholder="Como aparece no banco"></div>
      <div class="input-grupo"><label class="input-label">CIDADE</label><input type="text" id="pp-pix-cidade" class="input" value="${escapeHtml(pixAtual.cidadeRecebedor || '')}"></div>
    </div>
    <div class="input-grupo"><label class="input-label">BANCO (OPCIONAL)</label><input type="text" id="pp-pix-banco" class="input" value="${escapeHtml((pixAtual.banco || '').replace(/^Banco /, ''))}" placeholder="Ex.: Inter, Nubank"></div>`;

  // Foto do profissional: quem pode editar o cadastro (dono; ou a própria pessoa, se for sócio). Vai pela API, que confere de quem é.
  const podeFoto = completo || configurar;
  let fotoProf = fotoServicoValida(p.foto) ? p.foto : '';
  const fotoInicial = fotoProf;
  const AJUDA_FOTO = 'Aparece para o cliente na hora de escolher o profissional. A foto é recortada em quadrado e reduzida automaticamente.';
  const blocoFoto = !podeFoto ? '' : `
    <div class="input-grupo">
      <label class="input-label">FOTO</label>
      <div style="display:flex;gap:14px;align-items:center;">
        <div id="prof-foto-previa" class="foto-previa" style="width:84px;height:84px;border-radius:50%;">${fotoProf ? `<img src="${fotoProf}" alt="">` : '<span>Sem foto</span>'}</div>
        <div style="display:flex;flex-direction:column;gap:8px;">
          <label class="btn-acao-secundario" style="cursor:pointer;text-align:center;">Escolher foto<input type="file" id="prof-foto-arquivo" accept="image/*" hidden></label>
          <button type="button" class="btn-acao-perigo" id="prof-foto-remover" ${fotoProf ? '' : 'hidden'}>Remover foto</button>
        </div>
      </div>
      <small class="campo-help" id="prof-foto-ajuda">${AJUDA_FOTO}</small>
    </div>`;

  const corpo = `
    ${blocoFoto}
    <div class="input-grupo">
      <label class="input-label">NOME</label>
      <input type="text" id="prof-nome" class="input" value="${escapeHtml(p.nome)}" placeholder="Nome completo">
    </div>
    <div class="form-grid">
      <div class="input-grupo">
        <label class="input-label">ESPECIALIDADE</label>
        <input type="text" id="prof-especialidade" class="input" value="${escapeHtml(p.especialidade || '')}" placeholder="Ex: Clássico, Moderno">
      </div>
      ${completo ? `<div class="input-grupo">
        <label class="input-label">COMISSÃO (%)</label>
        <input type="number" id="prof-comissao" class="input" value="${p.comissao || 50}" min="0" max="100">
      </div>` : ''}
    </div>
    ${completo ? `<div class="input-grupo">
      <label style="display:flex;gap:10px;align-items:center;cursor:pointer;">
        <input type="checkbox" id="prof-ativo" ${p.ativo !== false ? 'checked' : ''}>
        <span>Profissional ativo</span>
      </label>
    </div>` : ''}
    ${blocoServicos}
    ${blocoPrecos}
    ${blocoSinal}
    ${blocoPix}
    <h4 style="margin:20px 0 6px;font-family:'Bricolage Grotesque';font-weight:700;font-size:14px;">Horário de trabalho</h4>
    <p class="campo-help" style="margin:0 0 12px;">Intervalo próprio (opcional): se ficar desmarcado, vale o intervalo do estabelecimento (em Configurações).</p>
    <div class="horarios-conf">
      ${dias.map(dia => {
        // Profissional SEM horário próprio usa o do estabelecimento: ao editar, mostra esse (e não "tudo desligado"),
        // senão salvar qualquer coisa (preço, Pix) tiraria o profissional da agenda sem ninguém perceber.
        const herdado = id && !p.horarioTrabalho ? (state.barbearia.horarioFuncionamento || {})[dia] : null;
        const h = p.horarioTrabalho?.[dia] || herdado || { ativo: false, inicio: '09:00', fim: '18:00' };
        return `
          <div class="horario-linha" data-dia="${dia}">
            <div class="horario-dia">${labelsDias[dia]}</div>
            <div class="horario-switch">
              <label class="switch">
                <input type="checkbox" class="ht-ativo" ${h.ativo ? 'checked' : ''}>
                <span class="switch-slider"></span>
              </label>
            </div>
            <input type="time" class="horario-input ht-inicio" value="${h.inicio || '09:00'}">
            <input type="time" class="horario-input ht-fim" value="${h.fim || '18:00'}">
            ${htmlPausa('ht', h)}
          </div>
        `;
      }).join('')}
    </div>
  `;
  const rodape = `
    <button class="btn-acao-secundario" id="modal-cancel">Cancelar</button>
    <button class="btn-acao" id="modal-salvar">Salvar</button>
  `;
  abrirModal(id ? 'Editar profissional' : 'Novo profissional', corpo, rodape);
  const modoSinalEl = $('#pp-sinal-modo');
  if (modoSinalEl) {
    const mostrarDetalhes = () => { $('#pp-sinal-detalhes').style.display = modoSinalEl.value === 'ativo' ? '' : 'none'; };
    modoSinalEl.addEventListener('change', mostrarDetalhes); mostrarDetalhes();
  }

  if (podeFoto) {
    const previaFotoProf = () => {
      $('#prof-foto-previa').innerHTML = fotoProf ? `<img src="${fotoProf}" alt="">` : '<span>Sem foto</span>';
      $('#prof-foto-remover').hidden = !fotoProf;
    };
    $('#prof-foto-arquivo').addEventListener('change', async (ev) => {
      const arquivo = ev.target.files && ev.target.files[0];
      if (!arquivo) return;
      $('#prof-foto-ajuda').textContent = 'Preparando a foto…';
      try {
        fotoProf = await prepararFotoServico(arquivo);
        previaFotoProf();
        $('#prof-foto-ajuda').textContent = 'Foto pronta! Clique em Salvar para guardar.';
      } catch (err) {
        toast(err.message, 'erro');
        $('#prof-foto-ajuda').textContent = AJUDA_FOTO;
      }
      ev.target.value = '';
    });
    $('#prof-foto-remover').addEventListener('click', () => { fotoProf = ''; previaFotoProf(); });
  }
  const salvarFotoProf = async (profissionalId) => {
    if (podeFoto && fotoProf !== fotoInicial) await chamarEquipe('foto-profissional', { profissionalId, foto: fotoProf || null });
  };

  $('#modal-cancel').addEventListener('click', fecharModal);
  $('#modal-salvar').addEventListener('click', async () => {
    const horarioTrabalho = {};
    let erroHorario = '';
    $$('#modal-body .horario-linha').forEach(linha => {
      const dia = linha.dataset.dia;
      const { dia: horario, erro } = lerLinhaHorario(linha, 'ht');
      horarioTrabalho[dia] = horario;
      if (erro && !erroHorario) erroHorario = labelsDias[dia] + ': ' + erro;
    });
    if (erroHorario) { toast(erroHorario, 'erro'); return; }

    const dados = {
      nome: $('#prof-nome').value.trim(),
      especialidade: $('#prof-especialidade').value.trim(),
      horarioTrabalho
    };
    if (completo) { dados.comissao = Number($('#prof-comissao').value); dados.ativo = $('#prof-ativo').checked; }
    if (!dados.nome) { toast('Digite o nome', 'erro'); return; }

    if (!completo) {                                  // só o que as regras permitem a quem edita o próprio perfil
      try {
        await updateDoc(doc(db, 'barbearias', state.barbeariaId, 'profissionais', id), dados);
        await salvarPrecosEPixDoProfissional(id);
        await salvarFotoProf(id);
        toast('Perfil atualizado', 'sucesso');
        fecharModal();
      } catch (err) {
        console.error('Erro ao salvar perfil:', err);
        toast(err.code ? `Erro ao salvar (${err.code})` : err.message, 'erro');   // erro da API (ex.: chave Pix inválida) já vem em português
      }
      return;
    }

    // Profissional + vínculos com os serviços são gravados juntos (tudo ou nada).
    const profRef = id
      ? doc(db, 'barbearias', state.barbeariaId, 'profissionais', id)
      : doc(collection(db, 'barbearias', state.barbeariaId, 'profissionais'));
    const ativosDepois = Object.entries(state.profissionais)
      .filter(([pid, pr]) => pr.ativo !== false && pid !== profRef.id)
      .map(([pid]) => pid);
    if (dados.ativo) ativosDepois.push(profRef.id);

    const { alteracoes, erro } = calcularVinculosProfissional({
      servicos: state.servicos,
      profissionaisAtivosIds: ativosDepois,
      profissionalId: profRef.id,
      marcadosIds: $$('#modal-body .prof-serv-check:checked').map(c => c.value)
    });
    if (erro) { toast(erro, 'erro'); return; }

    try {
      const lote = writeBatch(db);
      if (id) lote.update(profRef, dados); else lote.set(profRef, dados);
      alteracoes.forEach(a => lote.update(
        doc(db, 'barbearias', state.barbeariaId, 'servicos', a.servicoId),
        { profissionaisIds: a.profissionaisIds }
      ));
      await lote.commit();
      if (id) await salvarPrecosEPixDoProfissional(id);
      await salvarFotoProf(profRef.id);
      toast(id ? 'Profissional atualizado' : 'Profissional criado', 'sucesso');
      fecharModal();
    } catch (err) {
      console.error('Erro ao salvar profissional:', err);
      toast(err.code ? `Erro ao salvar profissional (${err.code})` : err.message, 'erro');   // erro da API (ex.: chave Pix inválida) já vem em português
    }
  });
}

// Preços e Pix próprios vão pela API (api/equipe.js), que confere de quem é o perfil. Só envia o que a tela mostra.
async function salvarPrecosEPixDoProfissional(id) {
  const linhas = $$('#modal-body .preco-prof-linha');
  if (linhas.length) {
    const precos = {};
    linhas.forEach((l) => {
      const preco = l.querySelector('.pp-preco').value, dur = l.querySelector('.pp-duracao').value;
      precos[l.dataset.sid] = (preco === '' && dur === '') ? null : { preco: preco === '' ? null : Number(preco), duracaoMin: dur === '' ? null : Number(dur) };
    });
    await chamarEquipe('precos-profissional', { profissionalId: id, precos });
  }
  const chave = $('#pp-pix-chave');
  if (chave) {
    const pix = chave.value.trim() === '' ? null : {
      tipoChave: $('#pp-pix-tipo').value, chavePix: chave.value.trim(), nomeRecebedor: $('#pp-pix-nome').value,
      cidadeRecebedor: $('#pp-pix-cidade').value, banco: $('#pp-pix-banco').value
    };
    await chamarEquipe('pix-profissional', { profissionalId: id, pix });
  }
  const modoSinal = $('#pp-sinal-modo');
  if (modoSinal) {
    await chamarEquipe('sinal-profissional', { profissionalId: id, sinal: { modo: modoSinal.value, percentual: Number($('#pp-sinal-perc').value), prazoHoras: Number($('#pp-sinal-prazo').value) } });
  }
}

function deletarProfissional(id) {
  abrirModalExcluir({ profissionalId: id, nome: (state.profissionais[id] || {}).nome || 'profissional' });
}

// ========================================
// VIEW: EQUIPE (sócios e funcionários, com convite por link)
// ========================================
// Quem decide e grava é o servidor (api/equipe.js). Dois papéis convidáveis, em linguagem de dono de barbearia:
//  - Sócio: trabalha por conta própria no seu estabelecimento; cuida das próprias configurações (horário, preços, Pix, sinal);
//  - Funcionário: trabalha para o dono; vê só a própria agenda; o dono configura tudo dele.
const PAPEL_ROTULO = { dono: 'Dono', socio: 'Sócio', funcionario: 'Funcionário' };
const PAPEL_DESCRICAO = {
  socio: 'Trabalha por conta própria no seu estabelecimento. Vê só a própria agenda e cuida das próprias configurações: horário, preços, chave Pix e se cobra sinal. Você não vê o Pix dele.',
  funcionario: 'Trabalha para você. Vê só a própria agenda e os avisos dos agendamentos dele. Você configura tudo dele (horário, preços e sinal).'
};

async function chamarEquipe(action, dados = {}) {
  const resp = await fetch('/api/equipe', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ idToken: await auth.currentUser.getIdToken(), action, ...dados })
  });
  const corpo = await resp.json().catch(() => ({}));
  if (!resp.ok) throw new Error(corpo.erro || 'Não foi possível concluir. Tente de novo.');
  return corpo;
}

let equipeCache = null;
async function renderizarEquipe() {
  const el = $('#lista-equipe');
  if (!souDono()) { el.innerHTML = ''; return; }
  try {
    equipeCache = await chamarEquipe('listar');
  } catch (err) {
    el.innerHTML = '<div class="vazio-msg">' + escapeHtml(err.message) + '</div>';
    return;
  }
  const { membros, convites } = equipeCache;
  const inativos = equipeCache.inativos || [];
  const cartoesMembros = membros.map((m) => `
    <div class="item-card">
      <div class="item-card-header">
        ${avatarCartao((state.profissionais[m.profissionalId] || {}).foto, m.nome || m.email, "background:var(--accent);color:#fff;font-family:'Bricolage Grotesque';font-weight:700;")}
        <div style="flex:1;min-width:0;">
          <div class="item-card-titulo">${escapeHtml(m.nome || m.email)}${m.eu ? ' <span class="tag-inativo" style="background:var(--accent);color:#fff;">você</span>' : ''}</div>
          <div class="item-card-sub">${escapeHtml(m.email)}${m.profissionalNome ? ' · Atende como ' + escapeHtml(m.profissionalNome) : ''}</div>
        </div>
        <span class="tag-inativo" style="background:var(--surface-2);color:var(--text);">${escapeHtml(PAPEL_ROTULO[m.papel] || m.papel)}</span>
      </div>
      <div class="item-card-actions">
        ${m.podeModificar && m.papel !== 'dono' ? `<button class="btn-mini" data-acao="papel" data-uid="${escapeHtml(m.uid)}">Mudar papel</button>
        <button class="btn-mini" data-acao="desativar" data-uid="${escapeHtml(m.uid)}">Desativar cadastro</button>` : ''}
        ${m.podeExcluir ? `<button class="btn-mini perigo" data-acao="excluir" data-uid="${escapeHtml(m.uid)}" data-prof="${escapeHtml(m.profissionalId)}" data-nome="${escapeHtml(m.profissionalNome || m.nome || m.email)}">Excluir definitivamente</button>` : ''}
      </div>
    </div>`).join('');
  const cartoesInativos = inativos.length === 0 ? '' : `
    <h3 class="card-titulo" style="margin:22px 0 10px;">Cadastros desativados</h3>` + inativos.map((m) => `
    <div class="item-card" style="opacity:.8;">
      <div class="item-card-header">
        <div class="item-card-emoji" style="background:var(--surface-2);color:var(--text-muted);font-family:'Bricolage Grotesque';font-weight:700;">${escapeHtml(iniciais(m.nome || m.email))}</div>
        <div style="flex:1;min-width:0;">
          <div class="item-card-titulo">${escapeHtml(m.nome || m.email)} <span class="tag-inativo">Desativado</span></div>
          <div class="item-card-sub">${escapeHtml(m.email)}${m.profissionalNome ? ' · ' + escapeHtml(m.profissionalNome) : ''}</div>
        </div>
        <span class="tag-inativo" style="background:var(--surface-2);color:var(--text);">${escapeHtml(PAPEL_ROTULO[m.papel] || m.papel)}</span>
      </div>
      <div class="item-card-actions">
        ${m.podeReativar ? `<button class="btn-mini" data-acao="reativar" data-uid="${escapeHtml(m.uid)}">Reativar</button>` : ''}
        ${m.podeExcluir ? `<button class="btn-mini perigo" data-acao="excluir" data-uid="${escapeHtml(m.uid)}" data-prof="${escapeHtml(m.profissionalId)}" data-nome="${escapeHtml(m.profissionalNome || m.nome || m.email)}">Excluir definitivamente</button>` : ''}
      </div>
    </div>`).join('');
  const cartoesConvites = convites.length === 0 ? '' : `
    <h3 class="card-titulo" style="margin:22px 0 10px;">Convites enviados (aguardando)</h3>` + convites.map((c) => `
    <div class="item-card">
      <div class="item-card-header">
        <div style="flex:1;min-width:0;">
          <div class="item-card-titulo">${escapeHtml(c.nome)}</div>
          <div class="item-card-sub">${escapeHtml(c.email)}${c.profissionalNome ? ' · Atenderá como ' + escapeHtml(c.profissionalNome) : ''} · vale até ${escapeHtml(new Date(c.expiraEm).toLocaleDateString('pt-BR'))}</div>
        </div>
        <span class="tag-inativo" style="background:var(--surface-2);color:var(--text);">${escapeHtml(PAPEL_ROTULO[c.papel] || c.papel)}</span>
      </div>
      <div class="item-card-actions">
        <button class="btn-mini" data-acao="link" data-token="${escapeHtml(c.token)}">Copiar link</button>
        <button class="btn-mini" data-acao="whats" data-token="${escapeHtml(c.token)}">Enviar no WhatsApp</button>
        <button class="btn-mini perigo" data-acao="cancelar" data-token="${escapeHtml(c.token)}">Cancelar</button>
      </div>
    </div>`).join('');
  const vazio = membros.length <= 1 && convites.length === 0 && inativos.length === 0
    ? '<div class="vazio-msg" style="margin-top:14px;">Você ainda não convidou ninguém. Clique em "+ Convidar pessoa" para chamar um <strong>sócio</strong> ou um <strong>funcionário</strong>.</div>' : '';
  el.innerHTML = cartoesMembros + vazio + cartoesInativos + cartoesConvites;

  $$('#lista-equipe [data-acao]').forEach((b) => b.addEventListener('click', () => acaoEquipe(b.dataset.acao, b.dataset)));
}

function textoConviteWhats(nome, link) {
  return 'Oi ' + nome.split(' ')[0] + '! Você foi convidado(a) para a equipe de ' + (state.barbearia.nome || '') + ' no 77 AgendaPro. Crie seu acesso por este link (vale 7 dias): ' + link;
}

async function acaoEquipe(acao, dados) {
  const convite = (equipeCache.convites || []).find((c) => c.token === dados.token);
  try {
    if (acao === 'link') {
      await navigator.clipboard.writeText(convite.link);
      toast('Link copiado', 'sucesso');
    } else if (acao === 'whats') {
      window.open('https://wa.me/?text=' + encodeURIComponent(textoConviteWhats(convite.nome, convite.link)), '_blank');
    } else if (acao === 'cancelar') {
      if (!confirm('Cancelar o convite de ' + convite.nome + '? O link deixa de funcionar.')) return;
      await chamarEquipe('cancelar-convite', { token: dados.token });
      toast('Convite cancelado', 'sucesso');
      renderizarEquipe();
    } else if (acao === 'desativar') {
      const m = equipeCache.membros.find((x) => x.uid === dados.uid);
      if (!confirm('Desativar o cadastro de ' + (m.nome || m.email) + '? A pessoa perde o acesso e o profissional dela deixa de aparecer para os clientes. Nada é apagado: você pode reativar depois.')) return;
      const r = await chamarEquipe('remover', { uid: dados.uid });
      toast(r && r.profissionalDesativado ? 'Cadastro desativado. ' + r.profissionalDesativado + ' não aparece mais para os clientes.' + (r.agendamentosFuturos ? ' Atenção: ainda há ' + r.agendamentosFuturos + ' agendamento(s) futuro(s) marcado(s).' : '') : 'Cadastro desativado', 'sucesso');
      renderizarEquipe();
    } else if (acao === 'reativar') {
      await chamarEquipe('reativar', { uid: dados.uid });
      toast('Cadastro reativado', 'sucesso');
      renderizarEquipe();
    } else if (acao === 'excluir') {
      abrirModalExcluir({ profissionalId: dados.prof, nome: dados.nome || 'profissional' });
    } else if (acao === 'papel') {
      modalPapel(dados.uid);
    }
  } catch (err) {
    toast(err.message, 'erro');
  }
}


// ========================================
// VIEW: CLUBE (planos mensais e assinantes) — tudo pela API (api/_lib/clube.js); só o dono
// ========================================
let clubeCache = null;

async function chamarClube(action, dados = {}) {
  const resp = await fetch('/api/configurar-negocio', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ idToken: await auth.currentUser.getIdToken(), action, ...dados })
  });
  const corpo = await resp.json().catch(() => ({}));
  if (!resp.ok) throw new Error(corpo.erro || 'Não foi possível concluir. Tente de novo.');
  return corpo;
}

const FORMAS_PAGAMENTO = [['pix', 'Pix'], ['dinheiro', 'Dinheiro'], ['cartao', 'Cartão'], ['outro', 'Outro']];
const usosTexto = (usosPorMes) => usosPorMes > 0 ? usosPorMes + ' uso' + (usosPorMes === 1 ? '' : 's') + ' por mês' : 'usos ilimitados';

async function renderizarClube() {
  const el = $('#lista-clube');
  if (!souDono()) { el.innerHTML = ''; return; }
  try { clubeCache = await chamarClube('clube-listar'); }
  catch (err) { el.innerHTML = '<div class="vazio-msg">' + escapeHtml(err.message) + '</div>'; return; }
  const { planos, assinantes, kpis } = clubeCache;
  $('#clube-kpis').innerHTML = `
    <div class="kpi-card destaque"><div class="kpi-icon">🎟️</div><div class="kpi-info"><div class="kpi-label">Receita recorrente</div><div class="kpi-valor">${formatarMoeda(kpis.receitaRecorrente)}</div><div class="kpi-extra">por mês, dos assinantes ativos</div></div></div>
    <div class="kpi-card"><div class="kpi-icon">👥</div><div class="kpi-info"><div class="kpi-label">Assinantes ativos</div><div class="kpi-valor">${kpis.assinantesAtivos}</div><div class="kpi-extra">${planos.filter((p) => p.ativo !== false).length} plano(s) ativo(s)</div></div></div>`;
  if (!planos.length) {
    el.innerHTML = '<div class="vazio-msg">Você ainda não criou nenhum plano. Toque em <strong>Planos</strong> para criar o primeiro (ex.: "Clube do Corte", 4 cortes por mês).</div>';
    return;
  }
  if (!assinantes.length) {
    el.innerHTML = '<div class="vazio-msg">Nenhum assinante ainda. Depois de receber o pagamento do cliente, toque em <strong>+ Novo assinante</strong>.</div>';
    return;
  }
  const rotuloStatus = { ativa: ['Ativo', 'var(--success)'], vencida: ['Vencido', '#ffb86b'], cancelada: ['Cancelado', 'var(--text-muted)'] };
  el.innerHTML = assinantes.map((a) => {
    const [rot, cor] = rotuloStatus[a.status] || [a.status, 'var(--text-muted)'];
    const total = a.usosPorMes > 0 ? a.usosPorMes : null;
    const pct = total ? Math.min(100, Math.round(((a.usados + a.reservados) / total) * 100)) : 0;
    const vence = a.status === 'cancelada' ? '' : (a.diasParaVencer < 0 ? 'venceu em ' + formatarDataCurta(a.venceEm) : a.diasParaVencer === 0 ? 'vence hoje' : 'vence em ' + formatarDataCurta(a.venceEm) + (a.diasParaVencer <= 5 ? ' (' + a.diasParaVencer + ' dia' + (a.diasParaVencer === 1 ? '' : 's') + ')' : ''));
    return `
    <div class="item-card" ${a.status === 'cancelada' ? 'style="opacity:.6;"' : ''}>
      <div class="item-card-header">
        ${avatarCartao('', a.clienteNome, "background:var(--accent);color:#fff;font-family:'Bricolage Grotesque';font-weight:700;")}
        <div style="flex:1;min-width:0;">
          <div class="item-card-titulo">${escapeHtml(a.clienteNome)} <span class="tag-inativo" style="background:transparent;color:${cor};border:1px solid ${cor};">${rot}</span></div>
          <div class="item-card-sub">${escapeHtml(a.planoNome)} · ${formatarMoeda(a.preco)}/mês · ${escapeHtml(vence)}</div>
        </div>
      </div>
      <div style="margin:8px 0 4px;font-size:12px;color:var(--text-dim);">${total ? 'Usou ' + a.usados + ' de ' + total + (a.reservados ? ' · ' + a.reservados + ' agendado(s)' : '') : 'Usou ' + a.usados + ' · ' + usosTexto(0)}</div>
      ${total ? `<div style="height:6px;border-radius:4px;background:var(--surface-2);"><div style="height:6px;border-radius:4px;background:var(--accent);width:${pct}%;"></div></div>` : ''}
      <div class="item-card-actions" style="margin-top:10px;">
        ${a.podeRenovar || a.status === 'vencida' ? `<button class="btn-mini" data-clube="renovar" data-id="${escapeHtml(a.id)}">Registrar renovação</button>` : ''}
        ${a.status !== 'cancelada' ? `<button class="btn-mini perigo" data-clube="cancelar" data-id="${escapeHtml(a.id)}">Cancelar assinatura</button>` : ''}
        <a class="btn-mini" target="_blank" rel="noopener" href="https://wa.me/${encodeURIComponent(a.clienteWhatsapp)}">WhatsApp</a>
      </div>
    </div>`;
  }).join('');
  $$('#lista-clube [data-clube]').forEach((b) => b.addEventListener('click', () => acaoClube(b.dataset.clube, b.dataset.id)));
}

async function acaoClube(acao, id) {
  const a = clubeCache.assinantes.find((x) => x.id === id);
  try {
    if (acao === 'cancelar') {
      if (!confirm('Cancelar a assinatura de ' + a.clienteNome + '? Os horários já marcados com o plano continuam valendo; novos agendamentos voltam a ser cobrados normalmente.')) return;
      await chamarClube('clube-cancelar', { id });
      toast('Assinatura cancelada', 'sucesso');
      renderizarClube();
    } else if (acao === 'renovar') {
      const corpo = `<p style="font-size:14px;line-height:1.5;margin-bottom:12px;">Registrar o pagamento de <strong>${escapeHtml(a.clienteNome)}</strong> (${formatarMoeda(a.preco)}). Um novo ciclo de 30 dias começa hoje e o saldo de usos recomeça${a.status === 'ativa' && a.diasParaVencer > 0 ? '. Os usos que sobraram deste ciclo se encerram' : ''}.</p>
        <div class="input-grupo"><label class="input-label">COMO O CLIENTE PAGOU?</label><select id="clube-forma" class="input">${FORMAS_PAGAMENTO.map(([v, r]) => `<option value="${v}">${r}</option>`).join('')}</select></div>`;
      abrirModal('Registrar renovação', corpo, '<button class="btn-acao-secundario" id="modal-cancel">Voltar</button><button class="btn-acao" id="clube-ok">Já recebi, renovar</button>');
      $('#modal-cancel').addEventListener('click', fecharModal);
      $('#clube-ok').addEventListener('click', async () => {
        try { await chamarClube('clube-renovar', { id, forma: $('#clube-forma').value }); fecharModal(); toast('Renovado por mais 30 dias', 'sucesso'); renderizarClube(); }
        catch (err) { toast(err.message, 'erro'); }
      });
    }
  } catch (err) { toast(err.message, 'erro'); }
}

function modalNovoAssinante() {
  const ativos = (clubeCache.planos || []).filter((p) => p.ativo !== false);
  if (!ativos.length) { toast('Crie um plano primeiro (botão Planos).', 'erro'); return; }
  const corpo = `
    <div class="input-grupo"><label class="input-label">NOME DO CLIENTE</label><input type="text" id="ca-nome" class="input" placeholder="Nome completo"></div>
    <div class="input-grupo"><label class="input-label">WHATSAPP (é por ele que o cliente é reconhecido no agendamento)</label><input type="tel" id="ca-whats" class="input" placeholder="(21) 98765-4321" autocomplete="off"></div>
    <div class="input-grupo"><label class="input-label">PLANO</label><select id="ca-plano" class="input">${ativos.map((p) => `<option value="${escapeHtml(p.id)}">${escapeHtml(p.nome)} · ${formatarMoeda(p.preco)}/mês · ${escapeHtml(usosTexto(p.usosPorMes))}</option>`).join('')}</select></div>
    <div class="input-grupo"><label class="input-label">COMO O CLIENTE PAGOU?</label><select id="ca-forma" class="input">${FORMAS_PAGAMENTO.map(([v, r]) => `<option value="${v}">${r}</option>`).join('')}</select></div>
    <small class="campo-help">O pagamento vai direto para você; o sistema só registra. O plano vale por 30 dias a partir de hoje.</small>`;
  abrirModal('Novo assinante', corpo, '<button class="btn-acao-secundario" id="modal-cancel">Cancelar</button><button class="btn-acao" id="ca-ok">Já recebi, ativar plano</button>');
  $('#modal-cancel').addEventListener('click', fecharModal);
  $('#ca-ok').addEventListener('click', async () => {
    const botao = $('#ca-ok'); botao.disabled = true;
    try {
      await chamarClube('clube-assinar', { nome: $('#ca-nome').value.trim(), whatsapp: $('#ca-whats').value, planoId: $('#ca-plano').value, forma: $('#ca-forma').value });
      fecharModal(); toast('Assinatura ativada', 'sucesso'); renderizarClube();
    } catch (err) { toast(err.message, 'erro'); botao.disabled = false; }
  });
}

function modalPlanos() {
  const planos = clubeCache.planos || [];
  const corpo = `
    ${planos.length ? planos.map((p) => `
      <div class="item-card" ${p.ativo === false ? 'style="opacity:.6;"' : ''}>
        <div class="item-card-header"><div style="flex:1;min-width:0;"><div class="item-card-titulo">${escapeHtml(p.nome)} ${p.ativo === false ? '<span class="tag-inativo">Desativado</span>' : ''}</div>
        <div class="item-card-sub">${formatarMoeda(p.preco)}/mês · ${escapeHtml(usosTexto(p.usosPorMes))} · ${p.servicosIds.map((id) => escapeHtml((state.servicos[id] || {}).nome || '?')).join(', ')}</div></div></div>
        <div class="item-card-actions"><button class="btn-mini" data-plano="${escapeHtml(p.id)}">Editar</button></div>
      </div>`).join('') : '<p style="color:var(--text-dim);font-size:14px;">Nenhum plano ainda.</p>'}
    <div style="margin-top:14px;"><button class="btn-acao" id="plano-novo">+ Novo plano</button></div>`;
  abrirModal('Planos do clube', corpo, '<button class="btn-acao-secundario" id="modal-cancel">Fechar</button>');
  $('#modal-cancel').addEventListener('click', fecharModal);
  $('#plano-novo').addEventListener('click', () => modalEditarPlano(null));
  $$('#modal-body [data-plano]').forEach((b) => b.addEventListener('click', () => modalEditarPlano(planos.find((p) => p.id === b.dataset.plano))));
}

function modalEditarPlano(plano) {
  const p = plano || { nome: '', preco: '', usosPorMes: 4, servicosIds: [], ativo: true };
  const servicos = Object.entries(state.servicos).filter(([, s]) => s.ativo !== false).sort((a, b) => (a[1].ordem || 0) - (b[1].ordem || 0));
  const corpo = `
    <div class="input-grupo"><label class="input-label">NOME DO PLANO</label><input type="text" id="pl-nome" class="input" value="${escapeHtml(p.nome)}" placeholder="Ex.: Clube do Corte"></div>
    <div class="form-grid">
      <div class="input-grupo"><label class="input-label">PREÇO POR MÊS (R$)</label><input type="number" id="pl-preco" class="input" min="1" step="0.5" value="${p.preco}"></div>
      <div class="input-grupo"><label class="input-label">USOS POR MÊS</label><input type="number" id="pl-usos" class="input" min="0" max="60" step="1" value="${p.usosPorMes}"><small class="campo-help">0 = ilimitado</small></div>
    </div>
    <div class="input-grupo"><label class="input-label">SERVIÇOS INCLUÍDOS</label>
      <div class="nag-servicos-lista">${servicos.map(([sid, s]) => `<label class="nag-servico-item"><input type="checkbox" class="pl-serv" value="${escapeHtml(sid)}" ${p.servicosIds.includes(sid) ? 'checked' : ''}><span>${escapeHtml(s.nome)} · ${formatarMoeda(s.preco)}</span></label>`).join('')}</div>
      <small class="campo-help">O agendamento só é coberto pelo plano se TODOS os serviços escolhidos estiverem aqui. Cada agendamento coberto gasta 1 uso, quando o atendimento é concluído.</small></div>
    ${plano ? `<div class="input-grupo"><label style="display:flex;gap:10px;align-items:center;cursor:pointer;"><input type="checkbox" id="pl-ativo" ${p.ativo !== false ? 'checked' : ''}><span>Plano ativo (aceita novos assinantes)</span></label></div>` : ''}`;
  abrirModal(plano ? 'Editar plano' : 'Novo plano', corpo, '<button class="btn-acao-secundario" id="modal-cancel">Voltar</button><button class="btn-acao" id="pl-salvar">Salvar plano</button>');
  $('#modal-cancel').addEventListener('click', modalPlanos);
  $('#pl-salvar').addEventListener('click', async () => {
    try {
      await chamarClube('clube-plano', { plano: {
        id: plano ? plano.id : undefined, nome: $('#pl-nome').value, preco: Number($('#pl-preco').value), usosPorMes: Number($('#pl-usos').value || 0),
        servicosIds: $$('#modal-body .pl-serv:checked').map((c) => c.value), ativo: plano ? $('#pl-ativo').checked : true
      } });
      toast('Plano salvo', 'sucesso');
      clubeCache = await chamarClube('clube-listar');
      renderizarClube();
      modalPlanos();
    } catch (err) { toast(err.message, 'erro'); }
  });
}

// ---- Excluir definitivamente (Equipe e Profissionais): prévia dos agendamentos futuros, transferir ou cancelar, avisar os clientes
function dataCurta(chave) { const [, m, d] = String(chave).split('-'); return d + '/' + m; }

async function abrirModalExcluir({ profissionalId, nome }) {
  abrirModal('Excluir ' + nome + '?', '<p style="color:var(--text-dim);font-size:14px;">Verificando os agendamentos futuros...</p>', '<button class="btn-acao-secundario" id="modal-cancel">Voltar</button>');
  $('#modal-cancel').addEventListener('click', fecharModal);
  let previa;
  try { previa = await chamarEquipe('excluir-previa', { profissionalId }); }
  catch (err) { fecharModal(); toast(err.message, 'erro'); return; }

  const desenhar = (p) => {
    const temFuturos = p.futuros > 0;
    const opcoes = ['<option value="">Cancelar todos os agendamentos futuros</option>']
      .concat(p.destinos.map((d) => `<option value="${escapeHtml(d.id)}" ${d.id === p.destinoId ? 'selected' : ''}>Passar para ${escapeHtml(d.nome)} (mesmo dia e horário)</option>`)).join('');
    const linhas = p.itens.slice(0, 8).map((i) => `<div style="display:flex;justify-content:space-between;gap:10px;font-size:12px;padding:4px 0;border-bottom:1px solid var(--border);"><span>${escapeHtml(i.cliente)} · ${dataCurta(i.dataChave)} ${escapeHtml(i.horario)}</span><span style="color:${i.acao === 'transferir' ? 'var(--success)' : 'var(--warning, #ffb86b)'};white-space:nowrap;">${i.acao === 'transferir' ? 'passa' : 'cancela'}</span></div>`).join('');
    $('#modal-body').innerHTML = `
      <p style="font-size:14px;line-height:1.5;">${temFuturos ? `<strong>${escapeHtml(p.nome)} tem ${p.futuros} agendamento${p.futuros === 1 ? '' : 's'} futuro${p.futuros === 1 ? '' : 's'}.</strong>` : `<strong>${escapeHtml(p.nome)}</strong> não tem agendamentos futuros.`} O histórico e o faturamento ficam guardados.</p>
      ${p.bloqueio ? `<div class="vazio-msg" style="margin:10px 0;">${escapeHtml(p.bloqueio)}</div>` : ''}
      ${temFuturos && !p.bloqueio ? `
        <div class="input-grupo" style="margin-top:12px;"><label class="input-label">O QUE FAZER COM ELES?</label><select id="exc-destino" class="input">${opcoes}</select></div>
        ${p.destinoId ? `<div style="display:flex;gap:16px;font-size:13px;margin:6px 0 8px;"><span><strong style="color:var(--success);">${p.transferiveis}</strong> passam para o novo profissional</span><span><strong>${p.cancelados}</strong> cancelados</span></div>
        <small class="campo-help">Se o preço mudar, o cliente é avisado. O que não couber (horário ocupado ou serviço que o outro não faz) é cancelado.</small>` : `<small class="campo-help">Todos serão cancelados e os clientes avisados.</small>`}
        <div style="margin-top:8px;">${linhas}</div>` : ''}
      ${p.ligadoA.length ? `<label class="nag-servico-item" style="margin-top:14px;"><input type="checkbox" id="exc-login" checked> <span>Apagar também o login e o e-mail dele (${escapeHtml(p.ligadoA[0].email)})</span></label>` : ''}
      <small class="campo-help" style="display:block;margin-top:10px;">Isso não pode ser desfeito.</small>`;
    $('#modal-footer').innerHTML = `<button class="btn-acao-secundario" id="modal-cancel">Voltar</button><button class="btn-acao" id="exc-confirmar" style="background:#c0392b;" ${p.bloqueio ? 'disabled' : ''}>Excluir definitivamente</button>`;
    $('#modal-cancel').addEventListener('click', fecharModal);
    const sel = $('#exc-destino');
    if (sel) sel.addEventListener('change', async () => {
      try { previa = await chamarEquipe('excluir-previa', { profissionalId, destinoId: sel.value }); desenhar(previa); } catch (err) { toast(err.message, 'erro'); }
    });
    $('#exc-confirmar').addEventListener('click', async () => {
      const botao = $('#exc-confirmar'); botao.disabled = true; botao.textContent = 'Excluindo...';
      try {
        const destinoId = sel ? sel.value : '';
        const login = $('#exc-login');
        const r = await chamarEquipe('excluir-profissional', { profissionalId, acaoFuturos: destinoId ? 'transferir' : 'cancelar', destinoId, apagarLogin: login ? login.checked : false });
        fecharModal();
        toast(r.nome + ' foi excluído.' + (r.transferidos ? ' ' + r.transferidos + ' agendamento(s) transferido(s).' : '') + (r.cancelados ? ' ' + r.cancelados + ' cancelado(s).' : ''), 'sucesso');
        if (equipeCache) renderizarEquipe();
        if (r.semApp && r.semApp.length) modalAvisarClientes(r.nome, r.semApp);
      } catch (err) { toast(err.message, 'erro'); botao.disabled = false; botao.textContent = 'Excluir definitivamente'; }
    });
  };
  desenhar(previa);
}

// Clientes que NÃO têm o app (não receberam o aviso automático): o dono avisa por WhatsApp com a mensagem pronta
function modalAvisarClientes(profNome, lista) {
  const link = location.origin + '/' + state.barbeariaId;
  const texto = (c) => {
    const quem = (c.nome || '').split(' ')[0] || 'tudo bem';
    const quando = dataCurta(c.dataChave) + ' às ' + c.horario;
    return c.acao === 'transferir'
      ? 'Oi ' + quem + '! Aqui é da ' + (state.barbearia.nome || '') + '. ' + profNome + ' não atende mais com a gente e seu horário de ' + quando + ' passou para ' + c.para + '. Qualquer dúvida, é só chamar.'
      : 'Oi ' + quem + '! Aqui é da ' + (state.barbearia.nome || '') + '. Precisei cancelar seu horário de ' + quando + ' porque ' + profNome + ' não atende mais com a gente. Quer remarcar? ' + link;
  };
  const corpo = `<p style="color:var(--text-dim);font-size:13px;margin-bottom:12px;line-height:1.5;">Estes clientes não têm o app e não receberam aviso. Toque para avisar por WhatsApp com a mensagem pronta.</p>
    ${lista.map((c) => `<div style="display:flex;gap:10px;align-items:center;padding:10px 0;border-bottom:1px solid var(--border);"><div style="flex:1;min-width:0;"><div style="font-weight:600;font-size:14px;">${escapeHtml(c.nome)}</div><div style="font-size:12px;color:var(--text-muted);">${dataCurta(c.dataChave)} ${escapeHtml(c.horario)} · ${c.acao === 'transferir' ? 'passou para ' + escapeHtml(c.para) : 'cancelado'}</div></div><a class="btn-mini" target="_blank" rel="noopener" href="https://wa.me/${encodeURIComponent(c.whatsapp)}?text=${encodeURIComponent(texto(c))}">Avisar</a></div>`).join('')}`;
  abrirModal('Avisar clientes', corpo, '<button class="btn-acao-secundario" id="modal-cancel">Fechar</button>');
  $('#modal-cancel').addEventListener('click', fecharModal);
}

// Escolha de papel com cartões que explicam o que cada um enxerga (nada de "permissões" técnicas)
function htmlEscolhaPapel(atual) {
  const cartao = (valor, titulo) => `
    <label class="nag-servico-item" style="align-items:flex-start;border:1px solid var(--border);border-radius:12px;padding:12px;margin-bottom:8px;">
      <input type="radio" name="conv-papel" value="${valor}" ${atual === valor ? 'checked' : ''}>
      <span><strong>${titulo}</strong><br><small class="campo-help">${escapeHtml(PAPEL_DESCRICAO[valor])}</small></span>
    </label>`;
  return `<div class="input-grupo"><label class="input-label">QUEM É ESSA PESSOA?</label>${cartao('socio', 'Sócio')}${cartao('funcionario', 'Funcionário')}</div>`;
}
const lerPapel = () => ($('input[name="conv-papel"]:checked') || {}).value || '';

function modalConvidar() {
  const livres = equipeCache.profissionais.filter((p) => p.ativo && !p.vinculado);
  const corpo = `
    <div class="input-grupo"><label class="input-label">NOME</label><input type="text" id="conv-nome" class="input" placeholder="Nome da pessoa"></div>
    <div class="input-grupo"><label class="input-label">E-MAIL (será o login da pessoa)</label><input type="email" id="conv-email" class="input" placeholder="pessoa@email.com" autocomplete="off"></div>
    ${htmlEscolhaPapel('funcionario')}
    <div class="input-grupo">
      <label class="input-label">AGENDA DESSA PESSOA</label>
      <select id="conv-prof" class="input">
        <option value="__novo">Criar uma agenda nova com o nome da pessoa</option>
        ${livres.map((p) => `<option value="${escapeHtml(p.id)}">${escapeHtml(p.nome)}</option>`).join('')}
      </select>
      <small class="campo-help">É a agenda que os clientes enxergam para agendar com essa pessoa.</small>
    </div>`;
  const rodape = `<button class="btn-acao-secundario" id="modal-cancel">Cancelar</button><button class="btn-acao" id="modal-salvar">Gerar convite</button>`;
  abrirModal('Convidar pessoa', corpo, rodape);
  $('#modal-cancel').addEventListener('click', fecharModal);
  $('#modal-salvar').addEventListener('click', async () => {
    const nome = $('#conv-nome').value.trim();
    const escolha = $('#conv-prof').value;
    const dados = { nome, email: $('#conv-email').value.trim(), papel: lerPapel() };
    if (escolha === '__novo') dados.novoProfissional = nome; else dados.profissionalId = escolha;
    const btn = $('#modal-salvar'); btn.disabled = true; btn.textContent = 'Gerando...';
    try {
      const r = await chamarEquipe('convidar', dados);
      abrirModal('Convite pronto', `
        <p style="color:var(--text-dim);font-size:14px;line-height:1.5;margin-bottom:14px;">Envie este link para <strong>${escapeHtml(nome)}</strong>. A pessoa cria a própria senha e já entra na equipe. O link vale 7 dias e só funciona com o e-mail informado.</p>
        <input type="text" class="input" id="conv-link" readonly value="${escapeHtml(r.link)}">`,
        `<button class="btn-acao-secundario" id="conv-copiar">Copiar link</button><button class="btn-acao" id="conv-whats">Enviar no WhatsApp</button>`);
      $('#conv-copiar').addEventListener('click', async () => { try { await navigator.clipboard.writeText(r.link); toast('Link copiado', 'sucesso'); } catch (_) { $('#conv-link').select(); } });
      $('#conv-whats').addEventListener('click', () => window.open('https://wa.me/?text=' + encodeURIComponent(textoConviteWhats(nome, r.link)), '_blank'));
      renderizarEquipe();
    } catch (err) {
      toast(err.message, 'erro');
      btn.disabled = false; btn.textContent = 'Gerar convite';
    }
  });
}

function modalPapel(uid) {
  const m = equipeCache.membros.find((x) => x.uid === uid);
  const corpo = `<p style="color:var(--text-dim);font-size:14px;margin-bottom:14px;"><strong>${escapeHtml(m.nome || m.email)}</strong></p>${htmlEscolhaPapel(m.papel)}
    <small class="campo-help">Ao virar sócio, o sinal por Pix dele começa DESLIGADO (ele decide) e o Pix, o sinal e os preços dele passam a ser só dele.</small>`;
  const rodape = `<button class="btn-acao-secundario" id="modal-cancel">Cancelar</button><button class="btn-acao" id="modal-salvar">Salvar</button>`;
  abrirModal('Mudar papel', corpo, rodape);
  $('#modal-cancel').addEventListener('click', fecharModal);
  $('#modal-salvar').addEventListener('click', async () => {
    try {
      await chamarEquipe('alterar', { uid, papel: lerPapel() });
      toast('Papel atualizado', 'sucesso');
      fecharModal();
      renderizarEquipe();
    } catch (err) { toast(err.message, 'erro'); }
  });
}

// Pergunta inicial ao dono (Dashboard) e botão em Configurações para ligar/desligar a aba Equipe
async function definirEquipe(ativa) {
  try {
    await chamarEquipe('equipe-ativar', { ativa });
    state.equipeAtiva = ativa;
    aplicarPermissoesNaTela();
    renderizarPerguntaEquipe();
    renderizarCartaoEquipeConfig();
    if (ativa) irPara('equipe');
  } catch (err) { toast(err.message, 'erro'); }
}

function renderizarPerguntaEquipe() {
  const box = $('#equipe-pergunta');
  if (!box) return;
  if (!souDono() || state.equipeAtiva !== undefined) { box.hidden = true; box.innerHTML = ''; return; }
  box.hidden = false;
  box.innerHTML = `
    <div class="pendencias-titulo">👥 Você trabalha sozinho ou tem equipe?</div>
    <div class="pendencias-sub">Se tiver <strong>sócios</strong> ou <strong>funcionários</strong>, cada um entra com o próprio login e vê só o que faz sentido para ele. Você pode mudar isso depois em Configurações.</div>
    <div class="pendencia-acoes" style="margin-top:10px;display:flex;gap:8px;flex-wrap:wrap;">
      <button type="button" id="btn-equipe-sim" class="btn-acao">Tenho equipe</button>
      <button type="button" id="btn-equipe-nao" class="btn-acao-secundario">Trabalho sozinho</button>
    </div>`;
  $('#btn-equipe-sim').onclick = () => definirEquipe(true);
  $('#btn-equipe-nao').onclick = () => definirEquipe(false);
}

function renderizarCartaoEquipeConfig() {
  const card = $('#card-equipe-config');
  if (!card) return;
  card.style.display = souDono() ? '' : 'none';
  const ligada = state.equipeAtiva === true;
  $('#equipe-config-texto').textContent = ligada
    ? 'A aba Equipe está ligada: você convida sócios e funcionários e cada um entra com o próprio login.'
    : 'A aba Equipe está desligada. Ligue quando for convidar um sócio ou funcionário.';
  const btn = $('#btn-equipe-alternar');
  btn.textContent = ligada ? 'Desligar a aba Equipe' : 'Ligar a aba Equipe';
  btn.onclick = () => definirEquipe(!ligada);
}

// ========================================
// VIEW: CLIENTES
// ========================================
// Clientes: a lista aparece assim que as fichas chegam; o "Faturado" de cada um (que precisa do histórico inteiro) entra depois.
// Antes a aba esperava as DUAS consultas, uma depois da outra, antes de mostrar qualquer coisa.
function carregarDadosDeClientes() {
  if (state.carregandoClientes) return;
  state.carregandoClientes = true;
  const inicio = Date.now();
  const redesenhar = (nome) => { anotarAba(nome, Date.now() - inicio); if (state.viewAtual === 'clientes') renderizarClientes(); };
  Promise.all([
    carregarClientes().then(() => redesenhar('clientes')),
    garantirHistorico('2000-01-01').then(() => redesenhar('historico-clientes'))
  ])
    .then(() => { state.carregandoClientes = false; })
    .catch((err) => { state.carregandoClientes = false; console.error('Erro ao carregar clientes:', err); $('#clientes-total').textContent = 'Não foi possível carregar os clientes. Tente de novo.'; });
}

function renderizarClientes() {
  const faltaHistorico = state.historicoDesde > '2000-01-01';
  if (!state.clientesCarregados || faltaHistorico) carregarDadosDeClientes();
  if (!state.clientesCarregados) {
    $('#clientes-total').textContent = 'Carregando clientes...';
    return;
  }
  const lista = Object.entries(state.clientes).map(([whats, c]) => ({ ...c, whatsapp: whats }));
  $('#clientes-total').textContent = `${lista.length} cliente${lista.length !== 1 ? 's' : ''} cadastrado${lista.length !== 1 ? 's' : ''}${faltaHistorico ? ' · calculando o faturado...' : ''}`;

  const filtro = ($('#busca-cliente').value || '').toLowerCase();
  const filtrados = filtro
    ? lista.filter(c => c.nome?.toLowerCase().includes(filtro) || c.whatsapp.includes(filtro))
    : lista;

  filtrados.sort((a, b) => (b.totalAgendamentos || 0) - (a.totalAgendamentos || 0));

  if (filtrados.length === 0) {
    $('#lista-clientes-admin').innerHTML = '<div class="vazio-msg">Nenhum cliente encontrado</div>';
    return;
  }

  // soma o faturado uma vez só (antes varria todos os agendamentos para CADA cliente)
  const faturadoPor = {};
  Object.values(state.agendamentos).forEach((a) => { if (a.status === 'concluido') faturadoPor[a.clienteWhatsapp] = (faturadoPor[a.clienteWhatsapp] || 0) + (a.valorTotal || 0); });

  $('#lista-clientes-admin').innerHTML = filtrados.map(c => {
    const total = c.totalAgendamentos || 0;
    const faturado = faturadoPor[c.whatsapp] || 0;
    return `
      <div class="item-card">
        <div class="item-card-header">
          <div class="item-card-emoji" style="background:var(--accent);color:#fff;font-family:'Bricolage Grotesque';font-weight:700;">${escapeHtml(iniciais(c.nome))}</div>
          <div style="flex:1;">
            <div class="item-card-titulo">${escapeHtml(c.nome)}</div>
            <div class="item-card-sub">${escapeHtml(formatarWhatsapp(c.whatsapp))}</div>
          </div>
        </div>
        <div class="item-card-stats">
          <div>
            <div class="item-stat-num">${total}</div>
            <div class="item-stat-label">Visitas</div>
          </div>
          <div>
            <div class="item-stat-num">${faltaHistorico ? '…' : formatarMoeda(faturado)}</div>
            <div class="item-stat-label">Faturado</div>
          </div>
        </div>
        <div class="item-card-actions">
          <button class="btn-mini" onclick="window.open('https://wa.me/${escapeHtml(c.whatsapp)}', '_blank')">💬 Conversar</button>
        </div>
      </div>
    `;
  }).join('');
}

// ========================================
// VIEW: CONFIGURAÇÕES
// ========================================
// ---- Intervalo (almoço) nos horários ----
function htmlPausa(prefixo, h) {
  const ativo = !!(h && h.pausaInicio && h.pausaFim);
  return `
    <div class="horario-pausa">
      <label class="pausa-check"><input type="checkbox" class="${prefixo}-pausa-ativo" ${ativo ? 'checked' : ''}> Intervalo (almoço)</label>
      <input type="time" class="horario-input ${prefixo}-pausa-inicio" value="${(h && h.pausaInicio) || '12:00'}">
      <span>às</span>
      <input type="time" class="horario-input ${prefixo}-pausa-fim" value="${(h && h.pausaFim) || '13:00'}">
      <button type="button" class="link-copiar" data-copiar="${prefixo}" title="Repete o horário e o intervalo desta linha nos outros dias">Copiar para todos os dias</button>
    </div>`;
}

// Copia o horário de trabalho e o intervalo de UMA linha para todas as outras (não mexe em quais dias estão abertos).
function copiarLinhaParaTodos(botao) {
  const linha = botao.closest('.horario-linha');
  const p = botao.dataset.copiar;
  if (!linha || !p) return;
  const campo = (l, nome) => l.querySelector('.' + p + '-' + nome);
  const modelo = {
    inicio: campo(linha, 'inicio').value, fim: campo(linha, 'fim').value,
    pausaAtiva: campo(linha, 'pausa-ativo').checked, pausaInicio: campo(linha, 'pausa-inicio').value, pausaFim: campo(linha, 'pausa-fim').value
  };
  Array.from(linha.parentElement.querySelectorAll('.horario-linha')).forEach((l) => {
    campo(l, 'inicio').value = modelo.inicio;
    campo(l, 'fim').value = modelo.fim;
    campo(l, 'pausa-ativo').checked = modelo.pausaAtiva;
    campo(l, 'pausa-inicio').value = modelo.pausaInicio;
    campo(l, 'pausa-fim').value = modelo.pausaFim;
  });
  toast('Horário e intervalo copiados para todos os dias. Confira e salve.', 'sucesso');
}

// Lê a linha de um dia (estabelecimento: prefixo 'hf'; profissional: 'ht'). Devolve { dia, erro }: o intervalo só é gravado se estiver marcado.
function lerLinhaHorario(linha, prefixo) {
  const dia = {
    ativo: linha.querySelector('.' + prefixo + '-ativo').checked,
    inicio: linha.querySelector('.' + prefixo + '-inicio').value,
    fim: linha.querySelector('.' + prefixo + '-fim').value
  };
  if (linha.querySelector('.' + prefixo + '-pausa-ativo').checked) {
    dia.pausaInicio = linha.querySelector('.' + prefixo + '-pausa-inicio').value;
    dia.pausaFim = linha.querySelector('.' + prefixo + '-pausa-fim').value;
  }
  return { dia, erro: validarPausaDia(dia) };
}

// ---- Endereço (Configurações) ----
const CAMPOS_ENDERECO = ['cep', 'logradouro', 'numero', 'complemento', 'bairro', 'cidade', 'uf'];

function lerEnderecoForm() {
  const f = {};
  CAMPOS_ENDERECO.forEach((k) => { f[k] = ($('#conf-' + k).value || '').trim(); });
  return f;
}

function preencherEndereco() {
  const bloco = $('#bloco-endereco');
  if (!bloco || bloco.dataset.sujo === '1') return;          // não apaga o que a pessoa está digitando
  const e = state.barbearia.enderecoDetalhe || {};
  CAMPOS_ENDERECO.forEach((k) => { $('#conf-' + k).value = e[k] || ''; });
  $('#conf-link-mapa').value = state.barbearia.linkMapa || '';
  const teste = urlMapa(state.barbearia.linkMapa, consultaMapa(state.barbearia.enderecoDetalhe, state.barbearia.endereco));
  const aTeste = $('#conf-testar-mapa');
  if (aTeste) { aTeste.href = teste || '#'; aTeste.style.display = teste ? '' : 'none'; }
  $('#conf-endereco-atual').textContent = e.cep
    ? ''
    : (state.barbearia.endereco ? `Endereço cadastrado hoje: ${state.barbearia.endereco}. Preencha o CEP abaixo para completar (rua, número e CEP).` : 'Informe o endereço completo do seu estabelecimento.');
}

function enderecoMudou(f) {
  if (!CAMPOS_ENDERECO.some((k) => f[k])) return false;      // formulário vazio: não mexe no que já existe
  const atual = state.barbearia.enderecoDetalhe;
  if (!atual) return true;
  const mesmo = (k) => (k === 'cep' ? String(f[k]).replace(/\D/g, '') === String(atual[k] || '').replace(/\D/g, '') : String(f[k]).trim() === String(atual[k] || '').trim());
  return !CAMPOS_ENDERECO.every(mesmo);
}

// corpo: { endereco?, linkMapa? } — só o que mudou
async function salvarEnderecoApi(corpo) {
  const resp = await fetch('/api/configurar-negocio', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ idToken: await auth.currentUser.getIdToken(), ...corpo })
  });
  const resposta = await resp.json().catch(() => ({}));
  if (!resp.ok) { const e = new Error(resposta.erro || 'Não foi possível salvar o endereço.'); e.mensagemUsuario = e.message; throw e; }
}

function renderizarConfiguracoes() {
  $('#conf-nome').value = state.barbearia.nome || '';
  preencherEndereco();
  $('#conf-telefone').value = state.barbearia.telefone || '';
  $('#conf-slug').value = state.barbeariaId;
  $('#link-publico').textContent = `${window.location.origin}/${state.barbeariaId}`;

  // Sinal por Pix e limite semanal
  preencherRegrasAgendamento();
  preencherLogoConfig();

  // Status das notificações push (verifica se há pelo menos 1 dispositivo ativado)
  carregarStatusNotificacoes();

  // Horários
  const dias = diasDaSemana();
  const labels = { domingo: 'Domingo', segunda: 'Segunda', terca: 'Terça', quarta: 'Quarta', quinta: 'Quinta', sexta: 'Sexta', sabado: 'Sábado' };
  const hf = state.barbearia.horarioFuncionamento || {};
  $('#horarios-funcionamento').innerHTML = dias.map(dia => {
    const h = hf[dia] || { ativo: false, inicio: '09:00', fim: '18:00' };
    return `
      <div class="horario-linha" data-dia="${dia}">
        <div class="horario-dia">${labels[dia]}</div>
        <div class="horario-switch">
          <label class="switch">
            <input type="checkbox" class="hf-ativo" ${h.ativo ? 'checked' : ''}>
            <span class="switch-slider"></span>
          </label>
        </div>
        <input type="time" class="horario-input hf-inicio" value="${h.inicio || '09:00'}">
        <input type="time" class="horario-input hf-fim" value="${h.fim || '18:00'}">
        ${htmlPausa('hf', h)}
      </div>
    `;
  }).join('');

  // QR Code
  const linkPublico = `${window.location.origin}/${state.barbeariaId}`;
  const qrEl = $('#qr-code-container');
  qrEl.innerHTML = '';
  carregarQRCode().then(() => {
    qrEl.innerHTML = '';
    new QRCode(qrEl, {
      text: linkPublico,
      width: 180,
      height: 180,
      colorDark: '#000000',
      colorLight: '#ffffff',
      correctLevel: QRCode.CorrectLevel.M
    });
  }).catch(() => {
    qrEl.innerHTML = '<div style="color:#666;">QR Code não disponível</div>';
  });
}

// ---- Logo do estabelecimento (Configurações → Identidade visual): vai pela API e aparece no topo do link do cliente
function preencherLogoConfig() {
  const logo = fotoServicoValida(state.barbearia.logo) ? state.barbearia.logo : '';
  const previa = $('#logo-previa');
  if (!previa) return;
  previa.innerHTML = logo ? `<img src="${logo}" alt="" style="object-fit:contain;background:#fff;">` : '<span>Sem logo</span>';
  $('#logo-remover').hidden = !logo;
}

async function enviarLogo(logo) {
  const resp = await fetch('/api/configurar-negocio', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ idToken: await auth.currentUser.getIdToken(), logo })
  });
  const corpo = await resp.json().catch(() => ({}));
  if (!resp.ok) throw new Error(corpo.erro || 'Não foi possível salvar o logo.');
  state.barbearia.logo = logo || undefined;
  preencherLogoConfig();
}

function ligarLogoConfig() {
  const arquivoEl = $('#logo-arquivo');
  if (!arquivoEl) return;
  const AJUDA = 'Funciona melhor com imagem quadrada. A logo inteira é mantida, sem cortes.';
  arquivoEl.addEventListener('change', async (ev) => {
    const arquivo = ev.target.files && ev.target.files[0];
    if (!arquivo) return;
    $('#logo-ajuda').textContent = 'Preparando a logo…';
    try {
      await enviarLogo(await prepararFotoServico(arquivo, { contido: true }));
      toast('Logo salva. Já aparece para os seus clientes.', 'sucesso');
    } catch (err) { toast(err.message, 'erro'); }
    $('#logo-ajuda').textContent = AJUDA;
    ev.target.value = '';
  });
  $('#logo-remover').addEventListener('click', async () => {
    try { await enviarLogo(''); toast('Logo removida', 'sucesso'); } catch (err) { toast(err.message, 'erro'); }
  });
}

function preencherRegrasAgendamento() {
  const sinal = state.barbearia.sinal || {};
  if (document.activeElement && document.activeElement.closest && document.activeElement.closest('#card-regras-agendamento')) return;   // não apaga o que a pessoa está digitando
  $('#sinal-ativo').checked = sinal.ativo === true;
  $('#sinal-percentual').value = sinal.percentual || 50;
  $('#sinal-prazo-horas').value = sinal.prazoHoras || 24;
  $('#sinal-tipo-chave').value = sinal.tipoChave || '';
  $('#sinal-chave').value = sinal.chavePix || '';
  $('#sinal-nome-recebedor').value = sinal.nomeRecebedor || '';
  $('#sinal-cidade-recebedor').value = sinal.cidadeRecebedor || '';
  $('#sinal-banco').value = sinal.banco || '';
  $('#limite-semana').value = state.barbearia.limiteAgendamentosSemana || 0;
  $('#lembrete-cliente-min').value = String(minutosLembrete(state.barbearia));
  $('#retorno-automatico').checked = state.barbearia.retornoAutomatico !== false;
  $('#resumo-semanal').checked = state.barbearia.resumoSemanal !== false;
  $('#diretorio-ativo').checked = state.barbearia.diretorio === true;       // aparecer na busca do AgendaPro: só com o aval do dono
  $('#nome-icone').value = state.barbearia.nomeIcone || '';
  // Chave Pix do negócio: só o administrador pleno altera (os demais gerentes usam o Pix próprio, em Meu perfil)
  const soAdmin = !(state.papel.verTodos && state.papel.gerirNegocio);
  ['#sinal-tipo-chave', '#sinal-chave', '#sinal-nome-recebedor', '#sinal-cidade-recebedor', '#sinal-banco'].forEach((s) => { $(s).disabled = soAdmin; });
  let aviso = $('#aviso-pix-negocio');
  if (!aviso) {
    aviso = document.createElement('small');
    aviso.id = 'aviso-pix-negocio';
    aviso.className = 'campo-help';
    aviso.style.cssText = 'display:block;margin:0 0 12px;';
    $('#sinal-campos').appendChild(aviso);
  }
  aviso.textContent = soAdmin ? 'A chave Pix do estabelecimento só pode ser alterada pelo dono. Cada profissional define o próprio Pix em Meu perfil.' : '';
  $('#sinal-campos').style.opacity = $('#sinal-ativo').checked ? '1' : '0.55';
}

async function salvarRegrasAgendamento() {
  const btn = $('#btn-salvar-sinal');
  btn.disabled = true;
  btn.textContent = 'Salvando...';
  try {
    const resp = await fetch('/api/configurar-negocio', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        idToken: await auth.currentUser.getIdToken(),
        limiteAgendamentosSemana: Number($('#limite-semana').value || 0),
        lembreteClienteMin: Number($('#lembrete-cliente-min').value),
        retornoAutomatico: $('#retorno-automatico').checked,
        resumoSemanal: $('#resumo-semanal').checked,
        diretorio: $('#diretorio-ativo').checked,
        nomeIcone: $('#nome-icone').value.trim(),
        sinal: {
          ativo: $('#sinal-ativo').checked,
          percentual: Number($('#sinal-percentual').value),
          prazoHoras: Number($('#sinal-prazo-horas').value),
          tipoChave: $('#sinal-tipo-chave').value,
          chavePix: $('#sinal-chave').value.trim(),
          nomeRecebedor: $('#sinal-nome-recebedor').value.trim(),
          cidadeRecebedor: $('#sinal-cidade-recebedor').value.trim(),
          banco: $('#sinal-banco').value.trim()
        }
      })
    });
    const corpo = await resp.json().catch(() => ({}));
    if (!resp.ok) throw new Error(corpo.erro || 'Não foi possível salvar.');
    if (corpo.sinal) $('#sinal-banco').value = corpo.sinal.banco || '';   // mostra já como ficou ("Banco Inter")
    toast('Regras de agendamento salvas', 'sucesso');
  } catch (err) {
    toast(err.message, 'erro');
  }
  btn.disabled = false;
  btn.textContent = 'Salvar regras de agendamento';
}

async function salvarConfiguracoes(e) {
  e.preventDefault();
  const botao = $('#btn-salvar-config');
  const rotuloBotao = botao ? botao.textContent : '';
  if (botao) { botao.disabled = true; botao.textContent = 'Salvando...'; }
  const dados = {
    nome: $('#conf-nome').value.trim(),
    telefone: $('#conf-telefone').value.trim(),
    horarioFuncionamento: {}
  };
  const nomesDia = { domingo: 'Domingo', segunda: 'Segunda', terca: 'Terça', quarta: 'Quarta', quinta: 'Quinta', sexta: 'Sexta', sabado: 'Sábado' };
  let erroHorario = '';
  $$('#horarios-funcionamento .horario-linha').forEach(linha => {
    const dia = linha.dataset.dia;
    const { dia: horario, erro } = lerLinhaHorario(linha, 'hf');
    dados.horarioFuncionamento[dia] = horario;
    if (erro && !erroHorario) erroHorario = nomesDia[dia] + ': ' + erro;
  });

  try {
    if (erroHorario) { const e = new Error(erroHorario); e.mensagemUsuario = erroHorario; throw e; }
    // endereço passa pelo servidor (valida CEP, número, UF...); só chama se a pessoa mexeu nele
    const end = lerEnderecoForm();
    const link = ($('#conf-link-mapa').value || '').trim();
    const paraApi = {};
    if (enderecoMudou(end)) paraApi.endereco = end;
    if (link !== (state.barbearia.linkMapa || '')) paraApi.linkMapa = link;
    if (Object.keys(paraApi).length) {
      await salvarEnderecoApi(paraApi);
      const bloco = $('#bloco-endereco'); if (bloco) bloco.dataset.sujo = '';
    }
    await updateDoc(doc(db, 'barbearias', state.barbeariaId), dados);
    toast('Configurações salvas', 'sucesso');
  } catch (err) {
    toast(err.mensagemUsuario || 'Não foi possível salvar. Tente de novo.', 'erro');
  } finally {
    if (botao) { botao.disabled = false; botao.textContent = rotuloBotao; }
  }
}

function baixarQR() {
  const canvas = $('#qr-code-container canvas') || $('#qr-code-container img');
  if (!canvas) { toast('QR Code não encontrado', 'erro'); return; }
  const link = document.createElement('a');
  link.download = `qrcode-${state.barbeariaId}.png`;
  link.href = canvas.tagName === 'IMG' ? canvas.src : canvas.toDataURL();
  link.click();
}

// ========================================
// MODAL HELPERS
// ========================================
function abrirModal(titulo, corpo, rodape = '') {
  $('#modal-titulo').textContent = titulo;
  $('#modal-body').innerHTML = corpo;
  $('#modal-footer').innerHTML = rodape;
  $('#modal-overlay').classList.remove('hidden');
}

function fecharModal() {
  $('#modal-overlay').classList.add('hidden');
}

// ESC fecha a janela aberta (editar profissional/serviço, novo agendamento, detalhes...) sem salvar.
document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape' && !$('#modal-overlay').classList.contains('hidden')) fecharModal();
});

// ========================================
// EVENTOS DAS VIEWS
// ========================================
function inicializarEventosViews() {
  $('#modal-close').addEventListener('click', fecharModal);
  $('#modal-overlay').addEventListener('click', (e) => {
    if (e.target.id === 'modal-overlay') fecharModal();
  });

  // Equipe
  $('#btn-convidar').addEventListener('click', () => { if (equipeCache) modalConvidar(); });
  $('#btn-clube-planos').addEventListener('click', () => { if (clubeCache) modalPlanos(); });
  $('#btn-clube-assinante').addEventListener('click', () => { if (clubeCache) modalNovoAssinante(); });

  // Dashboard
  $('#btn-atualizar-dash').addEventListener('click', renderizarDashboard);

  // Agenda
  $('#btn-data-prev').addEventListener('click', () => {
    state.agendaDataAtual.setDate(state.agendaDataAtual.getDate() - 1);
    renderizarAgenda();
  });
  $('#btn-data-next').addEventListener('click', () => {
    state.agendaDataAtual.setDate(state.agendaDataAtual.getDate() + 1);
    renderizarAgenda();
  });
  $('#btn-data-hoje').addEventListener('click', () => {
    state.agendaDataAtual = new Date();
    renderizarAgenda();
  });
  $('#agenda-data-input').addEventListener('change', (e) => {
    state.agendaDataAtual = chaveParaData(e.target.value);
    renderizarAgenda();
  });
  $('#filtro-profissional').addEventListener('change', (e) => {
    state.filtroProfissional = e.target.value;
    renderizarAgenda();
  });
  $('#filtro-status').addEventListener('change', (e) => {
    state.filtroStatus = e.target.value;
    renderizarAgenda();
  });
  $('#btn-novo-agendamento').addEventListener('click', () => modalNovoAgendamento());
  $('#btn-salvar-sinal').addEventListener('click', salvarRegrasAgendamento);
  ligarLogoConfig();
  UFS.forEach((uf) => { const o = document.createElement('option'); o.value = uf; o.textContent = uf; $('#conf-uf').appendChild(o); });
  ligarBuscaCep({ cep: 'conf-cep', logradouro: 'conf-logradouro', numero: 'conf-numero', bairro: 'conf-bairro', cidade: 'conf-cidade', uf: 'conf-uf', aviso: 'conf-cep-aviso' });
  $('#bloco-endereco').addEventListener('input', () => { $('#bloco-endereco').dataset.sujo = '1'; });
  document.addEventListener('click', (e) => {
    const b = e.target.closest && e.target.closest('.link-copiar');
    if (b) copiarLinhaParaTodos(b);
  });
  $('#sinal-ativo').addEventListener('change', () => { $('#sinal-campos').style.opacity = $('#sinal-ativo').checked ? '1' : '0.55'; });
  $('#btn-horarios-fixos').addEventListener('click', () => modalHorariosFixos());

  // Serviços
  $('#btn-novo-servico').addEventListener('click', () => modalServico());

  // Profissionais
  $('#btn-novo-profissional').addEventListener('click', () => modalProfissional());

  // Clientes
  $('#busca-cliente').addEventListener('input', renderizarClientes);

  // Configurações
  $('#form-config').addEventListener('submit', salvarConfiguracoes);
  $('#btn-baixar-qr').addEventListener('click', baixarQR);
  const btnNotif = $('#btn-ativar-notificacoes');
  if (btnNotif) btnNotif.addEventListener('click', ativarNotificacoes);
  const btnTesteNotif = $('#btn-testar-notificacao');
  if (btnTesteNotif) btnTesteNotif.addEventListener('click', enviarTesteNotificacao);
}

// ========================================
// START
// ========================================
inicializarAuth();
