cmake_minimum_required(VERSION 3.22)
project(StemRackConnect VERSION 0.2.5)

set(CMAKE_CXX_STANDARD 17)
set(CMAKE_CXX_STANDARD_REQUIRED ON)

include(FetchContent)
FetchContent_Declare(
  JUCE
  GIT_REPOSITORY https://github.com/juce-framework/JUCE.git
  GIT_TAG        8.0.4
)
FetchContent_MakeAvailable(JUCE)

juce_add_plugin(StemRackConnect
  COMPANY_NAME "StemRack"
  BUNDLE_ID com.stemrack.connect
  PLUGIN_MANUFACTURER_CODE Strk
  PLUGIN_CODE Src1
  FORMATS VST3
  PRODUCT_NAME "Stem Rack Connect"
  IS_SYNTH TRUE
  NEEDS_MIDI_INPUT TRUE
  NEEDS_MIDI_OUTPUT FALSE
  IS_MIDI_EFFECT FALSE
  EDITOR_WANTS_KEYBOARD_FOCUS FALSE
  COPY_PLUGIN_AFTER_BUILD TRUE
)

target_sources(StemRackConnect PRIVATE
  Source/PluginProcessor.cpp
  Source/PluginEditor.cpp
  Source/BridgeClient.cpp
  Source/PreviewBuffer.cpp
)

target_compile_definitions(StemRackConnect
  PUBLIC
    JUCE_WEB_BROWSER=0
    JUCE_USE_CURL=0
    JUCE_VST3_CAN_REPLACE_VST2=0
  PRIVATE
    STEMRACK_CONNECT_VERSION="${PROJECT_VERSION}"
    STEMRACK_CONNECT_VERSION_LABEL="v${PROJECT_VERSION}"
)

target_link_libraries(StemRackConnect
  PRIVATE
    juce::juce_audio_utils
    juce::juce_audio_processors
  PUBLIC
    juce::juce_recommended_config_flags
    juce::juce_recommended_lto_flags
    juce::juce_recommended_warning_flags
)
