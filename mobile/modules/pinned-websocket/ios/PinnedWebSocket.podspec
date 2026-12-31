Pod::Spec.new do |s|
  s.name           = 'PinnedWebSocket'
  s.version        = '1.0.0'
  s.summary        = 'Pinned WebSocket transport for Beta Player remote connections'
  s.description    = s.summary
  s.homepage       = 'https://bandcamp.com'
  s.license        = { :type => 'MIT' }
  s.author         = 'Beta Player'
  s.source         = { :path => '.' }
  s.platform       = :ios, '16.4'
  s.swift_version  = '5.9'
  s.static_framework = true
  s.dependency 'ExpoModulesCore'
  s.source_files   = 'PinnedWebSocketModule.swift'
  s.frameworks     = 'Security'
end
