{
  "targets": [
    {
      "target_name": "rubberband",
      "sources": [
        "src/addon.cpp",
        "vendor/rubberband/single/RubberBandSingle.cpp"
      ],
      "include_dirs": [
        "../../node_modules/node-addon-api",
        "vendor/rubberband"
      ],
      "cflags_cc": [ "-std=c++17", "-fexceptions" ],
      "cflags_cc!": [ "-fno-exceptions" ],
      "xcode_settings": {
        "GCC_ENABLE_CPP_EXCEPTIONS": "YES",
        "CLANG_CXX_LANGUAGE_STANDARD": "c++17",
        "CLANG_CXX_LIBRARY": "libc++",
        "MACOSX_DEPLOYMENT_TARGET": "10.15",
        "OTHER_CPLUSPLUSFLAGS": [ "-O3", "-ffast-math" ]
      },
      "msvs_settings": {
        "VCCLCompilerTool": { "ExceptionHandling": 1, "AdditionalOptions": [ "/std:c++17" ] }
      },
      "defines": [ "NAPI_VERSION=8" ]
    }
  ]
}
