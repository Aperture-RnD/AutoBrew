/*
 * test_main.c - Unity entry point for the gateway host tests (see run.mjs).
 */
#include "unity.h"

void run_core_tests(void);
void run_router_tests(void);
void run_ostore_tests(void);
void run_backfill_tests(void);

void setUp(void) {}
void tearDown(void) {}

int main(void)
{
    UNITY_BEGIN();
    run_core_tests();
    run_router_tests();
    run_ostore_tests();
    run_backfill_tests();
    return UNITY_END();
}
