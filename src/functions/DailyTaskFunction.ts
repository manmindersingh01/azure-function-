import { app, InvocationContext, Timer } from "@azure/functions";
import { PrismaClient } from "@prisma/client";

// Initialize Prisma Client
const prisma = new PrismaClient({
  datasources: {
    db: {
      url: process.env.DATABASE_URL,
    },
  },
});

export async function DailyCreditsFunction(
  myTimer: Timer,
  context: InvocationContext
): Promise<void> {
  const timeStamp = new Date().toISOString();

  try {
    context.log(`Daily Credits Function started at: ${timeStamp}`);

    if (myTimer.isPastDue) {
      context.log("Timer function is running late!");
    }

    // Test database connection
    try {
      await prisma.$queryRaw`SELECT 1`;
      context.log("Database connection verified");
    } catch (dbError) {
      throw new Error(`Database connection failed: ${dbError}`);
    }

    // Get current credits configuration
    const config = await prisma.creditsConfig.findFirst({
      orderBy: { id: "desc" },
    });

    if (!config) {
      context.log("No credits configuration found. Creating default config...");

      const defaultConfig = await prisma.creditsConfig.create({
        data: {
          signupCredits: 100,
          dailyCreditsEnabled: true,
          dailyCreditsAmount: 20,
          generationCost: 10,
          modificationCost: 5,
          isActiveDailyCredits: true,
        },
      });

      context.log(
        `Created default config with ${defaultConfig.dailyCreditsAmount} daily credits`
      );
      return;
    }

    // Check if daily credits are enabled
    if (!config.dailyCreditsEnabled || !config.isActiveDailyCredits) {
      context.log("Daily credits are disabled in configuration. Skipping execution.");
      return;
    }

    context.log(
      `Daily credits enabled! Adding ${config.dailyCreditsAmount} credits to all active users`
    );

    // Get ALL active users
    const activeUsers = await prisma.user.findMany({
      where: {
        isActive: true,
      },
      select: {
        id: true,
        clerkId: true,
        email: true,
        name: true,
        current_credits_daily: true,
        plan: true,
      },
    });

    context.log(`Found ${activeUsers.length} active users to give daily credits`);

    if (activeUsers.length === 0) {
      context.log("No active users found");
      return;
    }

    let stats = {
      updatedUsers: 0,
      totalCreditsAdded: 0,
      errors: 0,
      bucketsCreated: 0,
    };

    const today = new Date().toISOString().split("T")[0];
    const batchSize = 50;

    for (let i = 0; i < activeUsers.length; i += batchSize) {
      const batch = activeUsers.slice(i, i + batchSize);

      try {
        await prisma.$transaction(async (tx) => {
          for (const user of batch) {
            try {
              // Check if daily credits already given today
              const existingDailyCredits = await tx.credits_buckets.findFirst({
                where: {
                  user_id: user.id,
                  credit_type: "daily",
                  created_at: {
                    gte: new Date(today),
                  },
                },
              });

              if (existingDailyCredits) {
                context.log(`Daily credits already given to ${user.name} today`);
                continue;
              }

              // Set expiration to end of day (24 hours)
              const expiresAt = new Date();
              expiresAt.setDate(expiresAt.getDate() + 1);
              expiresAt.setHours(23, 59, 59, 999);

              // Create daily credits bucket
              await tx.credits_buckets.create({
                data: {
                  user_id: user.id,
                  credit_type: "daily",
                  amount: config.dailyCreditsAmount,
                  remaining_amount: config.dailyCreditsAmount,
                  expires_at: expiresAt,
                  reason: "Daily allocation",
                },
              });

              // Update user table - add to existing daily credits
              const updatedUser = await tx.user.update({
                where: { id: user.id },
                data: {
                  current_credits_daily: {
                    increment: config.dailyCreditsAmount,
                  },
                  lastCreditsReset: new Date(),
                  updatedAt: new Date(),
                },
              });

              // Create transaction record for audit trail
              await tx.creditsTransaction.create({
                data: {
                  userId: user.id,
                  transactionType: "daily",
                  amount: config.dailyCreditsAmount,
                  balanceAfter: updatedUser.current_credits_daily + updatedUser.current_credits_signup + updatedUser.current_credits_custom,
                  metadata: {
                    plan: user.plan,
                    date: today,
                    configId: config.id,
                    originalBalance: user.current_credits_daily,
                    executionTime: new Date().toISOString(),
                    expiresAt: expiresAt.toISOString(),
                  },
                },
              });

              stats.updatedUsers++;
              stats.totalCreditsAdded += config.dailyCreditsAmount;
              stats.bucketsCreated++;

              context.log(
                `Added ${config.dailyCreditsAmount} daily credits to ${user.name} (${user.email}). New daily balance: ${updatedUser.current_credits_daily}`
              );
            } catch (userError) {
              context.log.error(
                `Error updating user ${user.id} (${user.email}):`,
                userError
              );
              stats.errors++;
            }
          }
        });

        // Small delay between batches
        if (i + batchSize < activeUsers.length) {
          await new Promise((resolve) => setTimeout(resolve, 100));
        }
      } catch (batchError) {
        context.log.error(
          `Error processing batch starting at index ${i}:`,
          batchError
        );
        stats.errors += batch.length;
      }
    }

    // Mark expired credit buckets as expired
    const now = new Date();
    const expiredBuckets = await prisma.credits_buckets.updateMany({
      where: {
        is_expired: false,
        expires_at: {
          lte: now,
        },
      },
      data: {
        is_expired: true,
        updated_at: now,
      },
    });

    // Get final statistics
    const totalActiveUsers = await prisma.user.count({
      where: { isActive: true },
    });

    const totalSystemCredits = await prisma.user.aggregate({
      where: { isActive: true },
      _sum: {
        current_credits_daily: true,
        current_credits_signup: true,
        current_credits_custom: true,
      },
    });

    // Sync user totals from buckets for users whose buckets expired
    if (expiredBuckets.count > 0) {
      context.log(`Marked ${expiredBuckets.count} expired credit buckets`);
      
      // This could be optimized with a more complex query, but keeping it simple
      const usersWithExpiredCredits = await prisma.user.findMany({
        where: { isActive: true },
        include: {
          credits_buckets: {
            where: { is_expired: false },
          },
        },
      });

      for (const user of usersWithExpiredCredits) {
        const actualTotals = user.credits_buckets.reduce((acc, bucket) => {
          acc[bucket.credit_type] = (acc[bucket.credit_type] || 0) + bucket.remaining_amount;
          return acc;
        }, {} as any);

        await prisma.user.update({
          where: { id: user.id },
          data: {
            current_credits_signup: actualTotals.signup || 0,
            current_credits_daily: actualTotals.daily || 0,
            current_credits_custom: actualTotals.custom || 0,
            updatedAt: new Date(),
          },
        });
      }
    }

    // Optional: Clean up old transaction records
    const ninetyDaysAgo = new Date();
    ninetyDaysAgo.setDate(ninetyDaysAgo.getDate() - 90);

    const cleanupResult = await prisma.creditsTransaction.deleteMany({
      where: {
        createdAt: { lt: ninetyDaysAgo },
        transactionType: "daily",
      },
    });

    // Log summary
    context.log(`
    DAILY CREDITS SUMMARY:
    ========================
    Config: ${config.dailyCreditsAmount} credits per user
    Users processed: ${stats.updatedUsers}
    Buckets created: ${stats.bucketsCreated}
    Errors: ${stats.errors}
    Total credits distributed: ${stats.totalCreditsAdded}
    Total active users: ${totalActiveUsers}
    Expired buckets marked: ${expiredBuckets.count}
    System daily credits total: ${totalSystemCredits._sum.current_credits_daily || 0}
    System signup credits total: ${totalSystemCredits._sum.current_credits_signup || 0}
    System custom credits total: ${totalSystemCredits._sum.current_credits_custom || 0}
    Old transactions cleaned: ${cleanupResult.count}
    Completed at: ${new Date().toISOString()}
    ========================
    `);

    if (stats.errors > 0) {
      context.log.warn(`Function completed with ${stats.errors} errors`);
    } else {
      context.log("Daily credits distribution completed successfully!");
    }
  } catch (error) {
    context.log.error("Fatal error in Daily Credits Function:", error);
    throw error;
  } finally {
    await prisma.$disconnect();
  }
}

// Register the function to run every day at 12:00 PM UTC
app.timer("DailyCreditsFunction", {
  schedule: "0 0 12 * * *", // Every day at 12:00 PM UTC
  handler: DailyCreditsFunction,
});