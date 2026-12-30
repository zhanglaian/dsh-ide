package com.example;

import org.junit.jupiter.api.Disabled;
import org.junit.jupiter.api.DisplayName;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.params.ParameterizedTest;
import org.junit.jupiter.params.provider.ValueSource;
import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertTrue;

class MavenCalcTest {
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
    @ValueSource(ints = {1, 2})
    void paramPass(int value) {
        assertTrue(value > 0);
    }

    @ParameterizedTest
    @ValueSource(ints = {1, 2})
    void paramFail(int value) {
        assertTrue(value < 2);
    }

    @Test
    @DisplayName("maven display name")
    void displayNamed() {
        assertTrue(true);
    }
}
