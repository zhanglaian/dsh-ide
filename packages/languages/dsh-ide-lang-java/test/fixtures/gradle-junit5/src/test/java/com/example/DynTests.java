package com.example;

import java.util.stream.Stream;
import org.junit.jupiter.api.DynamicTest;
import org.junit.jupiter.api.TestFactory;
import org.junit.jupiter.params.ParameterizedTest;
import org.junit.jupiter.params.provider.ValueSource;
import static org.junit.jupiter.api.Assertions.assertTrue;

class DynTests {
    @TestFactory
    Stream<DynamicTest> myFactory() {
        return Stream.of(
            DynamicTest.dynamicTest("alpha", () -> assertTrue(true)),
            DynamicTest.dynamicTest("beta", () -> assertTrue(false))
        );
    }

    @ParameterizedTest(name = "named {0}")
    @ValueSource(strings = {"x", "y"})
    void namedParam(String value) {
        assertTrue(value.length() == 1);
    }
}
