/* eslint-disable */
/**
 * Encurta o questionário "Viver com Orgulho":
 *  - desativa 18 perguntas (blocos 1, 2 e 3) pedidas pela equipe;
 *  - move as perguntas restantes dos blocos 2 e 3 para o bloco 1 e renumera 1..N;
 *  - reformula a pergunta 3 do bloco 3;
 *  - desativa os blocos 2 e 3;
 *  - atualiza a descrição do questionário (que citava "3 blocos").
 *
 * Nada é apagado: perguntas e blocos ficam com active = false e todas as
 * respostas (user_answer) continuam no banco, ligadas à pergunta original.
 *
 * Pré-requisito: migration 20261203120000_add_active_to_block_and_question aplicada
 * (npx prisma migrate deploy) e a API nova já publicada.
 *
 * Uso (na pasta mentis-api, com DATABASE_URL apontando para o banco):
 *   node scripts/encurtar-questionario.js           -> simulação, não grava nada
 *   node scripts/encurtar-questionario.js --apply   -> aplica tudo em uma transação
 *
 * O script confere o texto de cada pergunta antes de mexer. Se algo não bater
 * (numeração ou texto diferente do esperado), aborta sem alterar nada.
 */
try {
  require('dotenv/config'); // o Prisma também carrega o .env sozinho
} catch {}
const { PrismaClient } = require('@prisma/client');

const APPLY = process.argv.includes('--apply');

// Numeração = posição da pergunta no bloco, como aparece no app (ordenada por "order").
const REMOVE = {
  1: {
    10: 'Escolaridade',
    12: 'Ingresso no ensino superior por cotas',
    13: 'No trabalho/escola, sua identidade de gênero é respeitada?',
    17: 'Última ocupação',
    18: 'Recebe auxílio financeiro do governo',
  },
  2: {
    2: 'Consegue falar abertamente sobre sua identidade com pessoas próximas?',
    5: 'Família aceita você como pessoa LGBTQIA+?',
    6: 'As pessoas próximas sentem orgulho de você?',
    12: 'Já sentiu que não havia espaço para você ser quem é?',
    13: 'Outras características impactam como você é tratado?',
    15: 'Acesso a informações seguras sobre saúde e prazer sexual',
  },
  3: {
    1: 'O prazer sexual é importante para seu bem-estar?',
    6: 'Vivencia momentos de prazer e atividades recreativas?',
    8: 'Existem áreas da sua vida que você gostaria de melhorar?',
    9: "O que significa 'ter qualidade de vida' para você?",
    12: 'Suas crenças pessoais dão forças para enfrentar dificuldades',
    14: 'Tem alguém com quem contar nos momentos difíceis?',
    15: 'Como você tem lidado com o estresse no cotidiano?',
  },
};

const REWORD = {
  block: 3,
  position: 3,
  from: 'Desejo sexual com frequência',
  to: 'Você sente desejo sexual com que frequência?',
};

const EXPECTED_COUNTS = { 1: 21, 2: 18, 3: 21 };

const OLD_DESCRIPTION =
  'Este questionário é dividido em 3 blocos. Complete cada bloco na ordem para avançar e liberar bonificações.';
const NEW_DESCRIPTION =
  'Responda todas as perguntas para concluir o questionário e liberar sua bonificação.';

const norm = (s) => (s || '').trim().replace(/\s+/g, ' ').toLowerCase();

function fail(msg) {
  console.error(`\n❌ ${msg}\nNada foi alterado.`);
  process.exit(1);
}

async function main() {
  const prisma = new PrismaClient();
  try {
    const questionnaires = await prisma.questionnaire.findMany({
      include: {
        blocks: {
          orderBy: { order: 'asc' },
          include: { questions: { orderBy: { order: 'asc' } } },
        },
      },
    });

    if (questionnaires.length !== 1) {
      fail(`Esperava 1 questionário, encontrei ${questionnaires.length}.`);
    }
    const questionnaire = questionnaires[0];
    const byOrder = Object.fromEntries(
      questionnaire.blocks.map((b) => [b.order, b]),
    );

    for (const n of [1, 2, 3]) {
      if (!byOrder[n]) fail(`Bloco de ordem ${n} não encontrado.`);
    }

    if (!byOrder[2].active && !byOrder[3].active) {
      console.log('✅ Já aplicado antes (blocos 2 e 3 inativos). Nada a fazer.');
      return;
    }

    // Validações: quantidade, "order" preenchido e sem empate, textos esperados
    for (const n of [1, 2, 3]) {
      const qs = byOrder[n].questions;
      if (qs.length !== EXPECTED_COUNTS[n]) {
        fail(
          `Bloco ${n} tem ${qs.length} perguntas, esperava ${EXPECTED_COUNTS[n]}.`,
        );
      }
      if (qs.some((q) => q.order === null)) {
        fail(`Bloco ${n} tem pergunta sem "order"; numeração ambígua.`);
      }
      if (new Set(qs.map((q) => q.order)).size !== qs.length) {
        fail(`Bloco ${n} tem perguntas com "order" repetido; numeração ambígua.`);
      }
      if (qs.some((q) => !q.active)) {
        fail(`Bloco ${n} já tem perguntas inativas; estado inesperado.`);
      }
    }

    const at = (block, position) => byOrder[block].questions[position - 1];

    const toRemove = [];
    for (const [block, positions] of Object.entries(REMOVE)) {
      for (const [position, text] of Object.entries(positions)) {
        const q = at(Number(block), Number(position));
        if (norm(q.question) !== norm(text)) {
          fail(
            `Bloco ${block}, pergunta ${position}: esperava "${text}", encontrei "${q.question}".`,
          );
        }
        toRemove.push(q);
      }
    }

    const reword = at(REWORD.block, REWORD.position);
    if (
      norm(reword.question) !== norm(REWORD.from) &&
      norm(reword.question) !== norm(REWORD.to)
    ) {
      fail(
        `Bloco ${REWORD.block}, pergunta ${REWORD.position}: esperava "${REWORD.from}", encontrei "${reword.question}".`,
      );
    }

    const removeIds = new Set(toRemove.map((q) => q.id));
    const finalQuestions = [1, 2, 3].flatMap((n) =>
      byOrder[n].questions.filter((q) => !removeIds.has(q.id)),
    );

    // Resumo
    console.log(`Questionário: ${questionnaire.title}`);
    console.log(`\nPerguntas desativadas (${toRemove.length}):`);
    for (const [block, positions] of Object.entries(REMOVE)) {
      for (const position of Object.keys(positions)) {
        console.log(
          `  - B${block} P${position}: ${at(Number(block), Number(position)).question}`,
        );
      }
    }
    console.log(`\nReformulada: "${reword.question}" -> "${REWORD.to}"`);
    console.log(
      `\nBloco 1 final (${finalQuestions.length} perguntas, título "${byOrder[1].title}"):`,
    );
    finalQuestions.forEach((q, i) => {
      const text = q.id === reword.id ? REWORD.to : q.question;
      console.log(`  ${String(i + 1).padStart(2)}. ${text}`);
    });
    console.log(`\nBlocos desativados: "${byOrder[2].title}", "${byOrder[3].title}"`);

    if (!APPLY) {
      console.log('\nSimulação: nada foi gravado. Rode com --apply para aplicar.');
      return;
    }

    await prisma.$transaction(async (tx) => {
      await tx.question.updateMany({
        where: { id: { in: [...removeIds] } },
        data: { active: false },
      });

      await tx.question.update({
        where: { id: reword.id },
        data: { question: REWORD.to },
      });

      for (const [i, q] of finalQuestions.entries()) {
        await tx.question.update({
          where: { id: q.id },
          data: { blockId: byOrder[1].id, order: i + 1 },
        });
      }

      await tx.block.updateMany({
        where: { id: { in: [byOrder[2].id, byOrder[3].id] } },
        data: { active: false },
      });

      if (norm(questionnaire.description) === norm(OLD_DESCRIPTION)) {
        await tx.questionnaire.update({
          where: { id: questionnaire.id },
          data: { description: NEW_DESCRIPTION },
        });
      } else {
        console.log(
          '\n⚠️  Descrição do questionário diferente da esperada; não alterada.',
        );
      }
    });

    console.log('\n✅ Aplicado com sucesso.');
  } finally {
    await prisma.$disconnect();
  }
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
