package com.example;

import org.junit.jupiter.api.Disabled;
import org.junit.jupiter.api.DisplayName;
import org.junit.jupiter.api.Nested;
import org.junit.jupiter.api.RepeatedTest;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.params.ParameterizedTest;
import org.junit.jupiter.params.provider.ValueSource;
import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertTrue;

class CalcTest {
    @Test
    void passes() {
        assertEquals(4, 2 + 2);
    }

    @Test
    void fails() {
        assertEquals(5, 2 + 2);
    }

    @Test
    @Disabled("not now")
    void skipped() {
        assertTrue(false);
    }

    @ParameterizedTest
    @ValueSource(ints = {1, 2, 3})
    void param(int value) {
        assertTrue(value > 0);
    }

    @ParameterizedTest
    @ValueSource(ints = {1, 2})
    void paramFail(int value) {
        assertTrue(value < 2);
    }

    @RepeatedTest(2)
    void repeated() {
        assertTrue(true);
    }

    @Test
    @DisplayName("display name test")
    void displayNamed() {
        assertTrue(true);
    }

    @Test
    void dynamicFactory() {
        org.junit.jupiter.api.DynamicTest t = org.junit.jupiter.api.DynamicTest.dynamicTest("dyn one", () -> assertTrue(true));
        assertTrue(t != null);
    }

    @Nested
    class InnerTests {
        @Test
        void innerPass() {
            assertTrue(true);
        }
    }
}
