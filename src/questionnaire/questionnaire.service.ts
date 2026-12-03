import { Injectable, NotFoundException } from '@nestjs/common';
import { PrismaService } from 'src/database/prisma.service';
import { CreateBlockResponseDto } from './dto/create-response.dto';
import { EmailService } from 'src/email/email.service';
import { OciService } from 'src/oci-storage/oci-storage.service';

@Injectable()
export class QuestionnaireService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly emailService: EmailService,
    private readonly ociService: OciService,
  ) {}

  // retorna todos os questionários com blocos e isCompleted (sem perguntas)
  async findAll(userId?: string) {
    const questionnaires = await this.prisma.questionnaire.findMany({
      include: {
        blocks: {
          where: { active: true },
          orderBy: { order: 'asc' },
          select: {
            id: true,
            title: true,
            order: true,
          },
        },
      },
    });

    if (userId) {
      // Se userId for fornecido, calcula isCompleted para cada bloco
      const questionnairesWithStatus = await Promise.all(
        questionnaires.map(async (questionnaire) => {
          const blocks = await this.getBlocksWithCompletionStatus(
            questionnaire.blocks,
            userId,
          );
          const hasAcceptedTerms = await this.hasAcceptedTerms(userId);
          return { ...questionnaire, blocks, hasAcceptedTerms };
        }),
      );
      return questionnairesWithStatus;
    }

    return questionnaires;
  }
  //criar consentimento
  async createConsent(
    userId: string,
    cpf: string,
    name: string,
    city: string,
  ): Promise<void> {
    try {
      await this.prisma.consentForm.create({
        data: {
          userId,
          cpf,
          name,
          city,
        },
      });
    } catch (error) {
      console.error('Error creating consent form:', error);
      throw new NotFoundException('Error creating consent form');
    }
  }
  //verifica se o usuario aceitou os termos por questionario
  async hasAcceptedTerms(userId: string): Promise<boolean> {
    const user = await this.prisma.consentForm.findUnique({
      where: { userId },
    });

    if (!user) {
      return false;
    }
    return true;
  }
  // calcula isCompleted para cada bloco sem trazer perguntas
  private async getBlocksWithCompletionStatus(
    blocks: { id: string }[],
    userId: string,
  ) {
    const blocksWithStatus = await Promise.all(
      blocks.map(async (block) => {
        const { totalQuestions, answeredQuestions } =
          await this.getBlockProgress(block.id, userId);

        return {
          ...block,
          isCompleted:
            totalQuestions > 0 && answeredQuestions >= totalQuestions,
        };
      }),
    );

    return blocksWithStatus;
  }

  // Progresso do usuário no bloco considerando só perguntas ativas.
  // Conta perguntas distintas respondidas (respostas duplicadas não inflam o total).
  private async getBlockProgress(blockId: string, userId: string) {
    const [totalQuestions, answeredQuestions] = await Promise.all([
      this.prisma.question.count({
        where: { blockId, active: true },
      }),
      this.prisma.question.count({
        where: { blockId, active: true, answers: { some: { userId } } },
      }),
    ]);

    return { totalQuestions, answeredQuestions };
  }

  // endpoint para lazy loading: retorna as perguntas ativas de um bloco.
  // Com userId, omite as que o usuário já respondeu (ex.: perguntas que vieram
  // de outro bloco já respondido), para ele responder só o que falta.
  async getQuestionsByBlock(blockId: string, userId?: string) {
    const questions = await this.prisma.question.findMany({
      where: {
        blockId,
        active: true,
        block: { active: true },
        ...(userId ? { answers: { none: { userId } } } : {}),
      },
      orderBy: { order: 'asc' },
    });
    return questions;
  }

  // retorna um único questionário (com blocos e perguntas)
  async findOne(id: string) {
    return await this.prisma.questionnaire.findUnique({
      where: { id },
      include: {
        blocks: {
          where: { active: true },
          orderBy: { order: 'asc' },
          include: {
            questions: {
              where: { active: true },
              orderBy: { question: 'asc' },
            },
          },
        },
      },
    });
  }

  async create(data: { title: string; description?: string }) {
    return await this.prisma.questionnaire.create({ data });
  }

  async remove(id: string) {
    return await this.prisma.questionnaire.delete({ where: { id } });
  }

  async update(id: string, data: { title?: string; description?: string }) {
    return await this.prisma.questionnaire.update({
      where: { id },
      data,
    });
  }

  async saveBlockResponses(responseDto: CreateBlockResponseDto) {
    const { userId, responses } = responseDto;

    try {
      // Salva as respostas
      const user = await this.prisma.user.findUnique({
        where: { id: userId },
        select: { email: true, name: true },
      });

      console.log('User found:', user);

      if (!user) {
        throw new NotFoundException('User not found');
      }

      // Ignora respostas para perguntas removidas do questionário
      const activeQuestions = await this.prisma.question.findMany({
        where: {
          id: { in: responses.map((r) => r.questionId) },
          active: true,
        },
        select: { id: true },
      });
      const activeIds = new Set(activeQuestions.map((q) => q.id));
      const validResponses = responses.filter((r) =>
        activeIds.has(r.questionId),
      );

      // Atualiza se o usuário já respondeu a pergunta; senão cria.
      // Evita respostas duplicadas para a mesma pergunta.
      await this.prisma.$transaction(async (tx) => {
        for (const response of validResponses) {
          const existing = await tx.userAnswer.findFirst({
            where: { userId, questionId: response.questionId },
            select: { id: true },
          });

          if (existing) {
            await tx.userAnswer.update({
              where: { id: existing.id },
              data: { answer: { value: response.value } },
            });
          } else {
            await tx.userAnswer.create({
              data: {
                userId,
                questionId: response.questionId,
                answer: { value: response.value },
              },
            });
          }
        }
      });

      // const block = await this.prisma.block.findUnique({
      //   where: { id: blockId },
      //   include: {
      //     questionnaire: {
      //       select: { id: true, title: true },
      //     },
      //   },
      // });

      // const downloadLink = await this.ociService.getFileByFileName(
      //   `questionnaires/${block?.questionnaire.id}/${blockId}`,
      // );

      // await this.emailService.sendEmail({
      //   to: user.email,
      //   subject: 'Bonificação por completar o questionário',
      //   context: {
      //     userName: user.name,
      //     questionnaireTitle: block?.questionnaire.title,
      //     downloadLink,
      //   },
      //   template: 'bonification',
      // });

      return {
        message: 'Respostas salvas com sucesso',
        responsesSaved: validResponses.length,
      };
    } catch (error) {
      // Log do erro para depuração
      console.error('Erro ao salvar respostas:', error);
      throw new NotFoundException('Erro ao salvar respostas');
    }
  }

  async getUserResponses(userId: string, blockId: string) {
    const blockTitle = await this.prisma.block.findUnique({
      where: { id: blockId },
      select: { title: true },
    });

    const userAnswers = await this.prisma.userAnswer.findMany({
      where: { userId, question: { blockId, active: true } },
      include: {
        question: {
          select: {
            id: true,
            question: true,
            blockId: true,
            order: true,
          },
        },
      },
      orderBy: { question: { order: 'asc' } },
    });

    return { blockTitle: blockTitle?.title, userAnswers };
  }

  // Verifica se o usuário tem acesso ao bloco e se já respondeu
  async checkBlockAccess(blockId: string, userId: string) {
    // Verifica se o bloco existe
    const block = await this.prisma.block.findUnique({
      where: { id: blockId },
      select: {
        id: true,
        title: true,
        active: true,
        questionnaire: {
          select: {
            id: true,
            title: true,
          },
        },
      },
    });

    if (!block || !block.active) {
      throw new NotFoundException('Block not found');
    }

    const { totalQuestions, answeredQuestions } = await this.getBlockProgress(
      blockId,
      userId,
    );

    // Usuário já respondeu se respondeu todas as perguntas ativas do bloco
    const hasAnswered =
      answeredQuestions >= totalQuestions && totalQuestions > 0;

    // Pode responder se tem acesso e ainda não respondeu
    const canAnswer = !hasAnswered;

    return {
      canAccess: canAnswer,
      blockTitle: block.title,
    };
  }
  async getBonusLink(blockId: string) {
    // Verifica se o bloco existe
    try {
      const block = await this.prisma.block.findUnique({
        where: { id: blockId },
      });

      if (!block) {
        throw new NotFoundException('Block not found');
      }

      return {
        link: block.bonus,
        status: 'success',
        statusCode: 200,
      };
    } catch (error) {
      console.error('Error fetching block:', error);
      throw new NotFoundException('Block not found');
    }
  }
  async createQuestion(
    blockId: string,
    questionData: {
      question: string;
      type: string;
      options?: string[];
      order: number;
    },
  ) {
    // Verifica se o bloco existe
    const block = await this.prisma.block.findUnique({
      where: { id: blockId },
    });

    if (!block) {
      throw new NotFoundException('Block not found');
    }

    // Conta o número atual de perguntas para definir a ordem
    // const questionCount = await this.prisma.question.count({
    //   where: { blockId: blockId },
    // });

    // Cria a nova pergunta com a ordem correta
    const newQuestion = await this.prisma.question.create({
      data: {
        blockId: blockId,
        question: questionData.question,
        type: questionData.type,
        options: questionData.options,
        order: questionData.order,
      },
    });

    return newQuestion;
  }

  async getDemographics() {
    // 1. Buscamos todas as respostas do tipo 'city_state'
    const answers = await this.prisma.userAnswer.findMany({
      where: {
        question: {
          type: 'city_state',
        },
      },
    });

    // 2. Agrupamos usando JavaScript/TypeScript
    // O Prisma não suporta agrupar por campos relacionados (like question.type)
    // e agrupar por chaves dentro de JSON diretamente com `groupBy`.
    const grouped = answers.reduce(
      (acc, curr) => {
        const answerData = curr.answer as { value?: string } | null;
        if (answerData && typeof answerData.value === 'string') {
          const cityState = answerData.value;
          acc[cityState] = (acc[cityState] || 0) + 1;
        }
        return acc;
      },
      {} as Record<string, number>,
    );

    // 3. Formatamos o resultado como um array para enviar à UI
    return Object.entries(grouped)
      .map(([cityState, count]) => ({
        cityState,
        count,
      }))
      .sort((a, b) => b.count - a.count);
  }
}
