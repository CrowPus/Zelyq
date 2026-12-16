# syntax=docker/dockerfile:1.7
#
# The image Android builds (the expo-build and store-build pipeline steps) run
# in on the local runner: Node 22, Java 17 and the Android SDK, ready, so a
# build does not download them every run.
#
# Zelyq builds it on the server the first time an Android build needs it, from
# the copy embedded in packages/runtime/src/pipeline-machines.ts
# (ANDROID_BUILD_DOCKERFILE): keep the two the same, and change the tag's last
# part there when this changes. To build it yourself:
#
#   docker build -t zelyq/android-build:node22-jdk17-sdk36-1 -f docker/android-build.Dockerfile .
#
# To use another image, set "Android build image" in Admin → Settings →
# Pipelines (ZELYQ_PIPELINE_ANDROID_IMAGE). It needs node, java 17, git and an
# Android SDK at $ANDROID_HOME.
#
# x86_64 servers only: Google ships the Android build tools for Linux on x86_64.
FROM node:22-bookworm
RUN apt-get update \
    && apt-get install --no-install-recommends -y openjdk-17-jdk-headless unzip \
    && rm -rf /var/lib/apt/lists/* \
    && ln -s "$(dirname "$(dirname "$(readlink -f "$(command -v javac)")")")" /opt/java
ENV JAVA_HOME=/opt/java \
    ANDROID_HOME=/opt/android-sdk \
    ANDROID_SDK_ROOT=/opt/android-sdk \
    PATH=$PATH:/opt/android-sdk/cmdline-tools/latest/bin:/opt/android-sdk/platform-tools
RUN mkdir -p /opt/android-sdk/cmdline-tools \
    && curl -fsSL -o /tmp/tools.zip https://dl.google.com/android/repository/commandlinetools-linux-13114758_latest.zip \
    && unzip -q /tmp/tools.zip -d /opt/android-sdk/cmdline-tools \
    && mv /opt/android-sdk/cmdline-tools/cmdline-tools /opt/android-sdk/cmdline-tools/latest \
    && rm /tmp/tools.zip \
    && (yes | sdkmanager --licenses >/dev/null) \
    && sdkmanager --install "platform-tools" "platforms;android-36" "build-tools;36.0.0" "ndk;27.1.12297006" "cmake;3.22.1" >/dev/null
# One JVM per build, room for React Native's native code, and Gradle's own task cache.
RUN mkdir -p /root/.gradle \
    && printf '%s\n' \
        'org.gradle.jvmargs=-Xmx4g -XX:MaxMetaspaceSize=1g -Dfile.encoding=UTF-8' \
        'org.gradle.daemon=false' \
        'org.gradle.parallel=true' \
        'org.gradle.caching=true' \
        'kotlin.daemon.jvmargs=-Xmx2g' \
        > /root/.gradle/gradle.properties
