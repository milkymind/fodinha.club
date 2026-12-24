import { Show, SignInButton } from '@clerk/nextjs'
import { ReactNode } from 'react'
import CustomUserMenu from './CustomUserMenu'
import { useGuest } from '../contexts/GuestContext'
import Logo from './Logo'
import PersistentHeader from './PersistentHeader'
import ProfileInit from './ProfileInit'
import styles from '../styles/Home.module.css'
import { clerkEnabled } from '../lib/clerk-config'

interface AuthWrapperProps {
  children: ReactNode
  gameId?: string
  playerId?: number
}

export default function AuthWrapper({ children, gameId, playerId }: AuthWrapperProps) {
  const { isGuest, setIsGuest } = useGuest()

  // Guest mode — or Clerk not configured at all (Phase 3: guest-only
  // boot) — shows the app with persistent header, no sign-in wall.
  // <Show> below must never render without ClerkProvider.
  if (isGuest || !clerkEnabled) {
    return (
      <>
        <PersistentHeader gameId={gameId} playerId={playerId} />
        <div style={{ paddingTop: '50px' }}>
          {children}
        </div>
      </>
    )
  }

  return (
    <>
      {/* Show this when user is NOT signed in */}
      <Show when="signed-out">
        <div style={{
          display: 'flex',
          flexDirection: 'column',
          alignItems: 'center',
          justifyContent: 'center',
          minHeight: '100vh',
          padding: '2rem',
          textAlign: 'center',
          backgroundColor: '#0a0a0a',
          color: 'white'
        }}>
          {/* Extra Large Logo - Using Logo component for proper rectangular dimensions */}
          <div style={{ marginBottom: '0.5rem' }}>
            <Logo size="large" />
          </div>
          
          <p style={{ fontSize: '1.2rem', marginBottom: '2rem', color: '#ccc' }}>
            Choose how you want to play.
          </p>
          
          <div style={{ display: 'flex', gap: '1rem', flexDirection: 'column', alignItems: 'center' }}>
            <SignInButton mode="modal">
              <button style={{
                backgroundColor: '#ff8400',
                color: 'white',
                padding: '12px 24px',
                border: 'none',
                borderRadius: '8px',
                fontSize: '16px',
                cursor: 'pointer',
                transition: 'background-color 0.2s',
                minWidth: '200px',
                fontWeight: '500'
              }}
              onMouseEnter={(e) => {
                e.currentTarget.style.backgroundColor = '#e67600'
              }}
              onMouseLeave={(e) => {
                e.currentTarget.style.backgroundColor = '#ff8400'
              }}
              >
                Sign In to Play
              </button>
            </SignInButton>
            
            <button
              onClick={() => setIsGuest(true)}
              style={{
                backgroundColor: 'transparent',
                color: '#ccc',
                padding: '12px 24px',
                border: '1px solid #333',
                borderRadius: '8px',
                fontSize: '16px',
                cursor: 'pointer',
                transition: 'all 0.2s',
                minWidth: '200px'
              }}
              onMouseEnter={(e) => {
                e.currentTarget.style.backgroundColor = '#2a2a2a'
                e.currentTarget.style.borderColor = '#444'
                e.currentTarget.style.color = '#fff'
              }}
              onMouseLeave={(e) => {
                e.currentTarget.style.backgroundColor = 'transparent'
                e.currentTarget.style.borderColor = '#333'
                e.currentTarget.style.color = '#ccc'
              }}
            >
              Continue as Guest
            </button>
          </div>
        </div>
      </Show>

      {/* Show this when user IS signed in */}
      <Show when="signed-in">
        <ProfileInit />
        <PersistentHeader gameId={gameId} playerId={playerId} />
        <div style={{ paddingTop: '50px' }}>
          {children}
        </div>
      </Show>
    </>
  )
} 